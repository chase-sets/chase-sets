import { describe, expect, it } from "vitest";
import { browserPayloadDigest, OperationProtocolError } from "../domain/operation-protocol";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { rawExportLifetime } from "../domain/raw-export-record";
import { coordinatorFixture } from "./coordinator-test-support";
import { liveExportFixture } from "./live-export-test-support";
import { pullFixture } from "./connector-order-pull-test-support";
import { floorFixture } from "./staged-import-floor-test-support";

type Fixture = Awaited<ReturnType<typeof coordinatorFixture>>;
type Claim = Fixture["claim"];

/** The server's next claim: the given operations under a fresh reservation, attempt and lease. */
function offer(f: Fixture, id: string, change: Partial<Claim["operations"][number]> = {}): Claim {
  return {
    ...f.claim,
    reservationId: `reservation-${id}`,
    reservedAt: new Date(f.now()).toISOString(),
    leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
    operations: [{ ...f.claim.operations[0]!, attemptId: `attempt-${id}`, claimGeneration: 2, ...change }],
  } as Claim;
}
/** Every tick builds its own coordinator, as a browser that slept or restarted does. */
const tick = (f: Fixture) => f.coordinator().coordinate(f.input);
const held = async (f: Readonly<{ journal: Fixture["journal"]; input: { connectionId: string } }>) =>
  (await f.journal.read(f.input.connectionId)).reservations.map((row) => [row.reservationId, row.phase]);
const leaseEnd = (f: Pick<Fixture, "claim">) => Date.parse(f.claim.leaseExpiresAt);

/** Loses or refuses every report until the server accepts them again. */
function unreported(f: Fixture, how: "lost" | "refused") {
  const platform = f.request.getMockImplementation()!;
  const server = { accepts: false };
  f.request.mockImplementation(async (request) => {
    if (server.accepts || !request.url.endsWith("/report")) return platform(request);
    if (how === "lost") throw new TypeError("synthetic-lost-report");
    return new Response(null, { status: 409 });
  });
  return server;
}

describe("work whose lease ran out while the browser slept", () => {
  it.each(["lost", "refused"] as const)(
    "a %s report holds back new work only until the server's clock passes the lease",
    async (how) => {
      const f = await coordinatorFixture();
      const server = unreported(f, how);
      expect((await tick(f)).outcome).toBe("unknown");
      f.setNow(leaseEnd(f) - 1);
      expect((await tick(f)).outcome).toBe("unknown");
      expect(await held(f)).toEqual([["reservation-1", "reported"]]);

      f.setNow(leaseEnd(f));
      expect(await tick(f)).toEqual({ outcome: "ok", pollWindowSeconds: 60 });
      expect(await held(f)).toEqual([]);

      server.accepts = true;
      f.claims.push(offer(f, "2", { operationId: "operation-2" }));
      expect((await tick(f)).outcome).toBe("ok");
      expect(f.dispatchOnce).toHaveBeenCalledTimes(2);
      // The retired operation may have changed TCGplayer, so its own record never lets it run again.
      f.claims.push(offer(f, "3"));
      expect((await tick(f)).outcome).toBe("unknown");
      expect(f.dispatchOnce).toHaveBeenCalledTimes(2);
    },
  );

  it("a browser clock ahead of the server's never lets work go early", async () => {
    const f = await coordinatorFixture();
    unreported(f, "refused");
    const platform = f.request.getMockImplementation()!;
    const serverNow = new Date(leaseEnd(f) - 1).toISOString();
    f.request.mockImplementation(async (request) => {
      const response = await platform(request);
      if (response.headers.has("X-Channel-Server-Time")) response.headers.set("X-Channel-Server-Time", serverNow);
      return response;
    });
    await tick(f);
    f.setNow(leaseEnd(f) + 2 * 86_400_000);
    expect((await tick(f)).outcome).toBe("unknown");
    expect(await held(f)).toEqual([["reservation-1", "reported"]]);
  });

  it("work that never started runs when the server offers it again", async () => {
    const f = await coordinatorFixture();
    // Interrupted, not failed: a preparation that fails hands its work back.
    f.prepare.mockRejectedValueOnce(new OperationProtocolError("stale-fence"));
    expect((await tick(f)).outcome).toBe("unknown");
    f.setNow(leaseEnd(f));
    expect((await tick(f)).outcome).toBe("ok");
    expect(await held(f)).toEqual([]);
    f.claims.push(offer(f, "2"));
    expect((await tick(f)).outcome).toBe("ok");
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
  });

  it("a result that never arrived answers the server's next claim without running again", async () => {
    const f = await coordinatorFixture();
    const server = unreported(f, "lost");
    await tick(f);
    server.accepts = true;
    f.setNow(leaseEnd(f));
    // The server refuses the first claim's late report and offers the operation again in the same tick.
    const platform = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (request) =>
      request.url.endsWith("/report") && (await request.clone().json()).reservationId === "reservation-1"
        ? new Response(null, { status: 409 })
        : platform(request),
    );
    f.claims.push(offer(f, "2"));
    expect((await tick(f)).outcome).toBe("ok");
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.reports.map((body) => JSON.parse(body))).toMatchObject([
      {
        reservationId: "reservation-2",
        outcomes: [{ attemptId: "attempt-2", claimGeneration: 2, outcome: { kind: "applied" } }],
      },
    ]);
    expect(await held(f)).toEqual([["reservation-2", "acked"]]);
  });

  it("reads resume in the tick that lets the old work go", async () => {
    const f = await coordinatorFixture();
    unreported(f, "refused");
    await tick(f);
    const offered = async () => {
      f.request.mockClear();
      await createConnectorOperationCoordinator({
        ...f.ports,
        skuAccess: async () => "required",
        historyAccess: async () => "required",
      }).coordinate(f.input);
      const claims = f.request.mock.calls
        .map(([request]) => request)
        .filter((request) => request.url.endsWith("/claim"));
      return Promise.all(claims.map(async (request) => Object.keys(await request.clone().json())));
    };
    for (const claim of await offered()) expect(claim).not.toContain("skuReads");
    f.setNow(leaseEnd(f));
    const after = await offered();
    expect(after).toHaveLength(2);
    expect(after[0]).not.toContain("skuReads");
    expect(after[1]).toEqual(expect.arrayContaining(["history", "skuReads"]));
  });

  it("a downloaded export is delivered under the next claim, without a second download", async () => {
    const f = await liveExportFixture();
    const first = await f.claim();
    f.platform.claims.push(first);
    // The browser sleeps with the file downloaded and journaled, before it is delivered.
    f.store.read.mockImplementationOnce(async () => {
      throw new OperationProtocolError("stale-fence");
    });
    const run = () => f.coordinator().coordinate(f.input);
    await run();
    expect(f.provider.calls).toHaveLength(1);
    expect((await held(f))[0]![1]).not.toBe("acked");

    f.setNow(Date.parse(first.leaseExpiresAt) + 3_600_000);
    // Kept, and no longer in the way of other work.
    expect((await run()).outcome).toBe("ok");
    expect(await held(f)).toHaveLength(1);
    f.platform.claims.push(
      await f.claim({ reservationId: "reservation-2", attemptId: "attempt-2", claimGeneration: 2 }),
    );
    expect((await run()).outcome).toBe("ok");
    expect(f.provider.calls).toHaveLength(1);
    expect(f.platform.posts.length).toBeGreaterThan(0);
    expect(f.lastOutcome()?.kind).toBe("live-export-complete");
    expect(await held(f)).toEqual([["reservation-2", "acked"]]);
  });

  it("a downloaded export nobody asks for again is let go with its file", async () => {
    const f = await liveExportFixture();
    const first = await f.claim();
    f.platform.claims.push(first);
    // The browser sleeps with the file downloaded and journaled, before it is delivered.
    f.store.read.mockImplementationOnce(async () => {
      throw new OperationProtocolError("stale-fence");
    });
    const run = () => f.coordinator().coordinate(f.input);
    await run();
    f.setNow(Date.parse(first.leaseExpiresAt) + rawExportLifetime - 1);
    await run();
    expect(await held(f)).toHaveLength(1);
    f.setNow(Date.parse(first.leaseExpiresAt) + rawExportLifetime);
    await run();
    expect(await held(f)).toEqual([]);
  });

  it("an order pull whose accepted orders changed while it slept starts over", async () => {
    const f = await pullFixture();
    const references = ["SYNTHETIC-ORDER-1"];
    const work = { chunkId: 1, references, postedReferences: references, acceptedReferences: [] as string[] };
    const claimed = async (accepted: string[], next = {}) => {
      const payload = { ...f.payload, work: { ...work, acceptedReferences: accepted } };
      const operation = { ...f.claim.operations[0]!, payload, payloadDigest: await browserPayloadDigest(payload) };
      return { ...f.claim, operations: [{ ...operation, ...next }] };
    };
    f.claims[0] = await claimed([]);
    f.dispatch.mockRejectedValueOnce(new Error("synthetic-sleep-during-pull"));
    const run = () => f.coordinator().coordinate(f.input);
    await run();
    const end = Date.parse(f.claim.leaseExpiresAt);
    f.setNow(end);
    f.claims.push({
      ...(await claimed(references, { attemptId: "attempt-2", claimGeneration: 2 })),
      reservationId: "reservation-2",
      reservedAt: new Date(end).toISOString(),
      leaseExpiresAt: new Date(end + 1_800_000).toISOString(),
    });
    f.dispatch.mockImplementationOnce(async (_unit, _signal, pull) => pull!.result("completeness-unproven"));
    expect((await run()).outcome).toBe("ok");
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(await held(f)).toEqual([["reservation-2", "acked"]]);
  });

  it("a staged import's lost settlement is still sent after its lease, until the server refuses it", async () => {
    for (const answer of ["accepts", "refuses"] as const) {
      const f = await floorFixture([1000, 1000]);
      const request = f.ports.request;
      let lost = true;
      let settlements = 0;
      f.ports.request = async (req) => {
        if (req.url.endsWith("/report") && Object.hasOwn(await req.clone().json(), "runSettlement")) {
          settlements++;
          if (lost) throw new TypeError("synthetic-lost-report");
          if (answer === "refuses") return new Response(null, { status: 409 });
        }
        return request(req);
      };
      const run = () => createConnectorOperationCoordinator(f.ports).coordinate(f.input);
      await run();
      f.advance(1_800_000);
      await run();
      expect(await held(f)).toEqual([["reservation-1", "reported"]]);
      lost = false;
      expect((await run()).outcome).toBe("ok");
      expect(await held(f)).toEqual(answer === "accepts" ? [["reservation-1", "acked"]] : []);
      expect(settlements).toBe(3);
      expect(f.starts).toHaveLength(2);
    }
  });
});
