import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  assertSyntheticEnvironment,
  buildConnectorArtifact,
  privateSentinel,
  queueOneOfEverything,
  registeredExecutors,
  settledKinds,
  startConnectorLoop,
  work,
  type ConnectorLoop,
} from "./connector-loop-support";

const executors = registeredExecutors();
const everyKind = executors.flatMap(({ kinds }) => kinds).sort();
const identityRead = "GET sp-api.tcgplayer.com/account/auth-detail";
const listing = () => work.listings([{ sku: "101", quantity: 1, amountMinor: 100, kind: "publish" }]);
let artifact: string;
let loop: ConnectorLoop | undefined;

beforeAll(async () => {
  artifact = await buildConnectorArtifact();
}, 60_000);
afterEach(async () => {
  await loop?.stop();
  loop = undefined;
});
async function paired(built = artifact) {
  loop = await startConnectorLoop(built);
  await loop.pair();
  return loop;
}
const writes = ({ tcgplayer }: ConnectorLoop) => tcgplayer.state.log.filter((line) => line.startsWith("POST"));
const outcomesOf = ({ platform }: ConnectorLoop, kind: string) =>
  platform.state.settled.filter(({ kinds }) => kinds.some((each) => each === kind)).map(({ outcomes }) => outcomes);

describe("one built connector artifact", { timeout: 60_000 }, () => {
  it("refuses to start where a provider session or credential is configured", () => {
    for (const key of ["TCGPLAYER_SESSION", "SYNTHETIC_PROVIDER_CREDENTIAL", "CONNECTOR_LAB_CONFIG_ROOT"])
      expect(() => assertSyntheticEnvironment({ [key]: "configured" })).toThrow("connector-loop-environment-refused");
    expect(() => assertSyntheticEnvironment({ PATH: "synthetic" })).not.toThrow();
  });

  it("claims, executes, posts and acknowledges every registered kind of work, and keeps nothing private", async () => {
    const day = await paired();
    queueOneOfEverything(day);
    await day.drain();
    expect(settledKinds(day)).toEqual(everyKind);
    expect(day.platform.queue).toEqual([]);
    expect(day.errors).toEqual([]);
    // The listing batch went through one staged upload and one move to Live.
    expect([day.platform.state.binds, day.platform.state.moves]).toEqual([1, 1]);
    expect(day.tcgplayer.inventory.live.map((row) => [row["TCGplayer Id"], row["Total Quantity"]])).toEqual([
      ["101", "1"],
      ["102", "4"],
      ["103", "0"],
      ["104", "5"],
    ]);
    const kept = await day.retained();
    expect(kept.stores["raw-exports"]).toEqual([]);
    expect(JSON.stringify(kept.stores["reservations"])).not.toMatch(/"phase":"(?!acked)/);
    const reported = day.platform.state.settled.map(({ body }) => body).join("\n");
    for (const text of [kept.text, reported]) expect(text).not.toContain(privateSentinel);
  });

  it.each(executors.map(({ key, kinds }) => [key, kinds] as const))(
    "without %s, only its work is left undone",
    async (key, kinds) => {
      const day = await paired(await buildConnectorArtifact(key));
      queueOneOfEverything(day);
      await day.drain();
      expect(settledKinds(day)).toEqual(everyKind.filter((kind) => !kinds.includes(kind)));
      expect(day.platform.queue.flatMap(({ work: left }) => left.kinds).sort()).toEqual([...kinds].sort());
    },
  );

  it("reports an import whose answer was lost once, never repeats it, and holds other work until it knows", async () => {
    const day = await paired();
    day.platform.add(work.liveExport(), work.canary());
    await day.drain();
    expect(settledKinds(day)).toEqual(["ready-to-ship-canary", "tcgplayer-live-export"]);

    day.tcgplayer.inventory.dropFinalize = true;
    day.platform.add(listing());
    await day.wake();
    const uploaded = writes(day);
    expect(uploaded.at(-1)).toBe("POST store.tcgplayer.com/admin/pricing/finalizeexportcsv");
    expect(outcomesOf(day, "publish")).toEqual([]);

    // TCGplayer won't say who is signed in, so the one read that could settle it has to wait, also after a restart.
    day.tcgplayer.state.sellerNamed = false;
    day.tcgplayer.state.orders.set("SYNTHETIC-TRACKED", { orderStatus: "Ready to Ship", trackingNumbers: [] });
    day.platform.add(work.tracking("SYNTHETIC-TRACKED"), work.liveExport());
    const before = { log: day.tcgplayer.state.log.length, settled: day.platform.state.settled.length };
    await day.restart();
    for (let wake = 0; wake < 3; wake++) await day.wake();
    expect(new Set(day.tcgplayer.state.log.slice(before.log))).toEqual(new Set([identityRead]));
    expect(day.platform.state.settled).toHaveLength(before.settled);

    day.tcgplayer.state.sellerNamed = true;
    await day.drain();
    expect(outcomesOf(day, "publish")).toEqual([["outcome-unknown"]]);
    // The import never gave its turn to send back, so the platform keeps it until that lease would have ended.
    expect(outcomesOf(day, "tcgplayer-tracking-writeback")).toEqual([]);
    await day.wake(1_200_000);
    await day.drain();
    expect(writes(day).filter((line) => line.includes("/admin/pricing/"))).toEqual(uploaded);
    expect(outcomesOf(day, "tcgplayer-tracking-writeback")).toEqual([["applied"]]);
    expect(day.platform.queue).toEqual([]);
  });

  it("writes nothing while the seller is signed out of TCGplayer, and finishes the same work once they sign back in", async () => {
    const day = await paired();
    day.tcgplayer.state.signedIn = false;
    queueOneOfEverything(day);
    await day.drain();
    expect(writes(day)).toEqual([]);
    expect(settledKinds(day)).toEqual(["ready-to-ship-canary"]);
    // Both order updates had their turn and went back to waiting.
    const returned = day.platform.state.returned.flatMap(({ kinds }) => kinds);
    expect(returned).toEqual(
      expect.arrayContaining(["tcgplayer-tracking-writeback", "tcgplayer-ship-without-tracking"]),
    );

    day.tcgplayer.state.signedIn = true;
    // A failed export is final; the platform plans a new one. Everything else is the same work offered again.
    day.platform.add(work.liveExport());
    await day.drain();
    expect(settledKinds(day)).toEqual(everyKind);
    expect(day.platform.queue).toEqual([]);
    expect(day.errors).toEqual([]);
  });

  it("sends TCGplayer nothing while the connection is paused with work in hand, then finishes it", async () => {
    const day = await paired();
    queueOneOfEverything(day);
    // Paused just as the claimed work is about to start.
    day.platform.state.beforeWindow = () => {
      day.platform.state.paused = true;
    };
    for (let wake = 0; wake < 3; wake++) await day.wake();
    expect(day.tcgplayer.state.log).toEqual([]);
    expect(day.platform.state.settled).toEqual([]);

    day.platform.state.beforeWindow = undefined;
    day.platform.state.paused = false;
    await day.drain();
    expect(settledKinds(day)).toEqual(everyKind);
  });

  it("goes on with new work after sleeping past a lease whose report was lost, without repeating the old", async () => {
    const day = await paired();
    day.tcgplayer.state.orders.set("SYNTHETIC-TRACKED", { orderStatus: "Ready to Ship", trackingNumbers: [] });
    day.platform.state.reportsLost = true;
    day.platform.add(work.tracking("SYNTHETIC-TRACKED"));
    await day.wake();
    const sent = writes(day);
    expect(sent.length).toBeGreaterThan(0);

    // The server settles the write itself once its lease runs out, and never offers it again.
    day.platform.state.reportsLost = false;
    const reads = day.platform.state.orderReadsOffered;
    await day.wake(2_400_000);
    await day.wake();
    expect(day.platform.state.orderReadsOffered).toBeGreaterThan(reads);
    day.platform.add(work.liveExport());
    await day.drain();
    expect(settledKinds(day)).toEqual(["tcgplayer-live-export"]);
    expect(writes(day)).toEqual(sent);
  });

  it("leaves no claims, credential or alarms once the connection is revoked, also after a restart", async () => {
    const day = await paired();
    day.platform.add(work.liveExport());
    await day.drain();
    const { log } = day.tcgplayer.state;
    const contacted = log.length;
    day.platform.state.revoked = true;
    queueOneOfEverything(day);
    await day.wake();
    const { claims, refusedClaims } = day.platform.state;
    expect([...day.alarms.keys()]).toEqual([]);
    await day.restart();
    await day.boot();
    expect(await day.wake()).toBe(false);
    expect([...day.alarms.keys()]).toEqual([]);
    expect([day.platform.state.claims, day.platform.state.refusedClaims]).toEqual([claims, refusedClaims]);
    expect(log).toHaveLength(contacted);
    const kept = await day.retained();
    expect(kept.credential).toBeUndefined();
    expect(kept.stores["raw-exports"]).toEqual([]);
    for (const token of [day.platform.state.access, day.platform.state.refresh]) expect(kept.text).not.toContain(token);
  });
});
