import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { browserPayloadDigest, type ConnectorExecutor } from "../domain/operation-protocol";
import { backgroundFixture } from "./connector-background-test-support";
import { floorFixture, validationRejectedResult } from "./staged-import-floor-test-support";
import { mutatedStagedImport } from "./coordinator-mutation-support";

const header = ["TCGplayer Id", "Condition", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"];
const records = ["101,Near Mint,private-sentinel,3,0,1.15", "102,Near Mint,unchanged,1,0,1.00"];
let url: string;
let body: string;
let calls: string[];
let status: number;
const server = createServer((req, res) => {
  calls.push([req.method, req.url, req.headers.authorization, req.headers.cookie].join("|"));
  res.writeHead(status, { "Content-Type": "text/csv" });
  res.write(body);
  res.end();
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback-unavailable");
  url = `http://127.0.0.1:${address.port}/basis`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function fixture(rows = records, invalidTargets = false, create = createConnectorOperationCoordinator) {
  calls = [];
  status = 200;
  body = [header.join(","), ...rows].join("\r\n");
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
  const proof = { connectionId: f.input.connectionId, pairingId: "pairing-1", header, expectedRows: rows.length };
  const settings = {
    maxRows: 500,
    proof: proof as typeof proof | null,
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
  // Every claim, and whether it was a provider-window claim (the server ignores a recovery there).
  const claimLog: { window: boolean; recovered: string | null }[] = [];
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
  const executor: ConnectorExecutor = {
    ...f.executor,
    prepare,
    dispatchOnce,
    stagedBasis: { url, inspect: () => settings.proof },
  };
  const request = vi.fn(async (req: Request) => {
    if (req.url === url) return fetch(req);
    if (settings.reportFailure && req.url.endsWith("/report")) return new Response(null, { status: 503 });
    if (req.url.endsWith("/claim")) {
      const entry = (await req.clone().json()).providerWindow;
      const recovered = req.headers.get("X-Channel-Sign-In-Recovered");
      claimLog.push({ window: Boolean(entry), recovered });
      if (entry) windows.push(entry);
      const response =
        !entry && settings.inventoryHold !== null
          ? Response.json(
              { reservation: null, pollWindowSeconds: 120 },
              { headers: { "X-Channel-Inventory-Hold": settings.inventoryHold } },
            )
          : await f.request(req);
      // The server acknowledges a recovery it admitted, which it does only on a work claim.
      if (entry || recovered !== "1") return response;
      const headers = new Headers(response.headers);
      headers.set("X-Channel-Sign-In-Recovery", "admitted");
      return new Response(response.body, { status: response.status, headers });
    }
    if (new URL(req.url).searchParams.has("basis")) {
      if (settings.authorityStatus !== 200) return new Response(null, { status: settings.authorityStatus });
      const dispatch = await (await f.request(req)).json();
      if (settings.changedAfterWait && f.ports.clock.monotonic() > 0) dispatch.policy.revision = "a".repeat(64);
      if (settings.wrongPairing) dispatch.pairingId = "changed";
      if (settings.staleAfterRead && calls.length) members[0]!.current = false;
      if (settings.oversizedAuthority)
        return new Response(" ".repeat(20000) + JSON.stringify({ dispatch, maxRows: settings.maxRows, members }));
      return Response.json({ dispatch, maxRows: settings.maxRows, members });
    }
    return f.request(req);
  });
  const coordinator = create({ ...f.ports, request, wait, executors: [executor] });
  return {
    ...f,
    members,
    proof,
    settings,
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
  // A held connection whose next readback is signed in, then two more ordinary polls.
  async function recoverAfterHold(create = createConnectorOperationCoordinator) {
    const f = await fixture(records, false, create);
    f.settings.inventoryHold = "signIn:3";
    expect((await f.run()).stagedHold).toMatchObject({
      heldListings: 3,
      nextAction: "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
    });
    f.settings.inventoryHold = "none";
    expect((await f.run()).inventoryClear).toBe(true);
    expect(f.claimLog.map(({ recovered }) => recovered)).toEqual([null, null]);
    expect(calls).toEqual([]);
    const before = f.claimLog.length;
    f.settings.inventoryHold = null;
    await f.run();
    expect(calls).toHaveLength(1);
    f.settings.inventoryHold = "none";
    await f.run();
    await f.run();
    return f.claimLog.slice(before);
  }
  it("restores the badge from empty claims and sends a recovery only after a signed-in readback", async () => {
    // The hold is gone, but this connection was last seen signed out: the next successful
    // readback is the seller-local recovery, sent once on a later work claim, which is the only
    // claim the server reads it on. Provider-window claims never carry or consume it.
    const after = await recoverAfterHold();
    expect(after.some(({ window }) => window)).toBe(true);
    expect(after.filter(({ window }) => window).every(({ recovered }) => recovered === null)).toBe(true);
    const work = after.filter(({ window }) => !window).map(({ recovered }) => recovered);
    expect(work[0]).toBeNull();
    expect(work.filter((value) => value === "1")).toHaveLength(1);
    expect(work.at(-1)).toBeNull();
    // Taken by whichever claim goes out first, the recovery is spent on the window's completion.
    const anyClaim = mutatedStagedImport({
      coordinator: [
        [
          "            ...headers,",
          `            ...(action === "claim" &&
            (await sellerSignIn(input).pending().then(async (id) => id !== null && (await sellerSignIn(input).admitted(id), true)))
              ? { "X-Channel-Sign-In-Recovered": "1" }
              : {}),`,
        ],
        ['recovery ? { "X-Channel-Sign-In-Recovered": "1" } : {},', "{},"],
      ],
    });
    const control = await recoverAfterHold(anyClaim.createConnectorOperationCoordinator);
    expect(control.some(({ window, recovered }) => window && recovered === "1")).toBe(true);
  });
  it("arms a recovery from a signed-out readback and never sends one without a later signed-in read", async () => {
    const f = await fixture();
    status = 401;
    const held = await f.run();
    expect(held.stagedHold?.nextAction).toContain("Sign in to TCGplayer");
    f.settings.inventoryHold = "none";
    await f.run();
    await f.run();
    expect(
      f.request.mock.calls
        .filter(([request]) => request.url.endsWith("/claim"))
        .every(([request]) => request.headers.get("X-Channel-Sign-In-Recovered") === null),
    ).toBe(true);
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
    expect(calls).toEqual(["GET|/basis||"]);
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
    expect(calls).toEqual(["GET|/basis||"]);
    expect(f.starts).toEqual([]);
  });
  it.each(["new SKU", "duplicate", "stale sequence", "wrong seller", "cap", "wrong digest"] as const)(
    "holds all members before a provider request: %s",
    async (reason) => {
      const f = await fixture();
      if (reason === "new SKU") f.members[1]!.externalListingId = null;
      if (reason === "duplicate") f.members[1]!.externalListingId = f.members[0]!.externalListingId;
      if (reason === "stale sequence") f.members[1]!.desiredStateSequence = "99";
      if (reason === "wrong seller") f.settings.wrongPairing = true;
      if (reason === "cap") f.settings.maxRows = 1;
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
    },
  );
  it.each([
    ["absent", records.slice(0, 1), "couldn't match a listing"],
    ["pending", [records[0]!, "102,Near Mint,b,1,-1,1.00"], "pending quantity changes"],
    ["nonmember pending", [...records, "103,Near Mint,c,1,1,1.00"], "pending quantity changes"],
    ["oversize", [records[0]!, "102,Near Mint," + "x".repeat(1_048_576) + ",1,0,1.00"], "larger than Chase Sets"],
    [
      "too many rows",
      Array.from({ length: 513 }, (_, i) => i + 101 + ",Near Mint,b,1,0,1.00"),
      "larger than Chase Sets",
    ],
    ["incomplete", records, "couldn't verify all"],
    ["schema", records, "couldn't verify all"],
    ["no proof", records, "couldn't verify all"],
    ["seller mismatch", records, "seller or listing details changed"],
    ["desired changed", records, "seller or listing details changed"],
  ] as const)("returns no partial run: %s", async (reason, rows, expected) => {
    const f = await fixture([...rows]);
    if (reason === "incomplete") f.proof.expectedRows++;
    if (reason === "schema") f.proof.header = [...header].reverse();
    if (reason === "no proof") f.settings.proof = null;
    if (reason === "seller mismatch") f.proof.pairingId = "other";
    if (reason === "desired changed") f.settings.staleAfterRead = true;
    expect((await f.run()).stagedHold).toMatchObject({
      heldListings: reason === "absent" ? 1 : 2,
      summary: expect.stringContaining(expected),
      nextAction: expect.any(String),
    });
    expect(calls).toEqual(["GET|/basis||"]);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(JSON.stringify(f.reports)).not.toContain("private-sentinel");
  });
});
