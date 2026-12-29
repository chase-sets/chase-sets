import { beforeEach, describe, expect, it, vi } from "vitest";
import { type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { context, fixture, owner, signal } from "./db-support";
import { choice, location, policy, setupRead } from "./setup-fixtures";
import { payload } from "../../credentials/tests/fixtures";
import {
  createChannelsEventStore,
  createConnectionEpochs,
  createConnectionPersistence,
} from "../../connections/api/owner-epochs";
import { createChannelConnectionRuntime } from "../../connections/api/runtime";
import { createConnectionHealthRuntime } from "../../connection-health/api/runtime";
import { createConnectionAttentionRuntime } from "../../connection-attention/api/runtime";
import { createConnectorLivenessReader } from "../../connector-feed/read-model/liveness";
import { resolveChannelHealthPolicy } from "../../connection-health/api/policy";
import { healthDigest } from "../../connection-health/domain/identity";
import { createEbaySellerSetupRuntime } from "../api/setup-runtime";
import { createEbaySellerSetupReconciliation } from "../api/setup-reconciliation";
import { ebaySellerSetupReconciliationPolicy } from "../domain/setup-reconciliation";
import { createEbaySellerSetupReconciliationProjector } from "../read-model/setup-reconciliation-projection";
import { EbaySelectedItemAbsent, readEbaySetupJson, type SetupRead } from "../api/setup-listing";
import type { ChannelHealthObservation } from "../../connection-health/domain/contracts";

const f = fixture("setup_reconciliation");
const activationDelay = 3000;
const cadence = 86400;
const at = "2026-11-20T00:00:00.000Z";
beforeEach(async () => {
  await f.db().query("TRUNCATE channels_ebay_seller_setup,channels_ebay_setup_cycles,channels_ebay_setup_lifecycle");
  await f
    .db()
    .query("DELETE FROM platform_policy_document_history WHERE policy_key=$1", [
      ebaySellerSetupReconciliationPolicy.policyKey,
    ]);
  await f
    .db()
    .query("DELETE FROM platform_policy_documents WHERE policy_key=$1", [
      ebaySellerSetupReconciliationPolicy.policyKey,
    ]);
});

async function harness(accountId = owner) {
  let ms = Date.parse(at);
  const now = () => new Date(ms);
  const advance = (seconds: number) => {
    ms += 1000 * seconds;
  };
  const eventStore = createChannelsEventStore({
    pool: f.db(),
    now: () => parseIsoUtcTimestamp(new Date(ms + activationDelay).toISOString()),
  });
  const r = f.runtime({ now, eventStore });
  vi.mocked(r.provider.exchange).mockResolvedValue({
    ...payload,
    issuedAt: at,
    accessExpiresAt: "2030-01-01T00:00:00.000Z",
    refresh: { kind: "present", token: "synthetic-refresh", expiresAt: "2030-01-01T00:00:00.000Z" },
  });
  vi.mocked(r.provider.identity).mockResolvedValue(`synthetic-subject-${accountId}`);
  const { connectionId } = await f.connect(r, accountId);
  const target = { accountId, connectionId };
  const connectionStream = `channels.connection-${connectionId}`;
  const connections = createChannelConnectionRuntime({
    db: f.db(),
    eventStore: createConnectionPersistence(eventStore, createConnectionEpochs(f.db())),
  });
  const health = createConnectionHealthRuntime({
    db: f.db(),
    eventStore,
    connectorLiveness: createConnectorLivenessReader(f.db()),
    resolvePolicy: (db, instant) => resolveChannelHealthPolicy(eventStore, db, instant),
    now: () => now().toISOString(),
  });
  const attention = createConnectionAttentionRuntime({ db: f.db(), eventStore, connectionHealth: health });
  const submit = vi.spyOn(health, "submitObservation");
  const read = vi.fn<SetupRead>(setupRead);
  const setup = (reading: SetupRead = setupRead) =>
    createEbaySellerSetupRuntime({
      db: f.db(),
      eventStore,
      ebayConnection: r.service,
      health,
      read: reading,
      now,
      storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    });
  const pool = f.db();
  const db: PgTransactionalPool = {
    ...pool,
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      return {
        release: client.release.bind(client),
        query<Row>(sql: string, args: readonly unknown[] = []) {
          // Keep the write-time SQL predicates on the same virtual clock as the schedule.
          if (sql.startsWith("WITH decision AS MATERIALIZED") && sql.includes("UPDATE channels_ebay_setup_cycles"))
            return client.query<Row>(sql.replace("clock_timestamp()", `$${args.length + 1}::timestamptz`), [
              ...args,
              now(),
            ]);
          return client.query<Row>(sql, args);
        },
      };
    },
  };
  const runner = (overrides: Partial<Parameters<typeof createEbaySellerSetupReconciliation>[0]> = {}) =>
    createEbaySellerSetupReconciliation({
      db,
      eventStore,
      ebayConnection: r.service,
      health,
      read,
      now,
      ...overrides,
    });
  const project = async (event: Awaited<ReturnType<typeof readCompleteStream>>[number]) => {
    const handlers = createEbaySellerSetupReconciliationProjector(f.db()).handlers;
    await handlers[event.eventType]!(toTransportEvent(event));
  };
  const events = async (streamId: string) => readCompleteStream(eventStore, { streamId });
  const policies = createPolicyRuntime({ eventStore, db: f.db() });
  async function publishPolicy(documentId?: string) {
    const definition = ebaySellerSetupReconciliationPolicy;
    const params = {
      value: definition.defaultValue,
      status: "active" as const,
      effectiveFrom: now().toISOString(),
      effectiveUntil: null,
      actorUserId: "usr_synthetic_controller",
    };
    const published = documentId
      ? await policies.revisePolicyDocument(definition, documentId, params, context())
      : await policies.createPolicyDocument(definition, params, context());
    const event = (await events(`platform-policy.document-${published.documentId}`)).at(-1)!;
    await policies.projectors[0].handlers[event.eventType]!(toTransportEvent(event));
    return {
      documentId: published.documentId,
      revision: JSON.stringify([published.documentId, String(published.version)]),
    };
  }
  const selectGeneration = async (previous = 0) => {
    await setup().select(target, choice(previous), context(accountId));
    const lifecycle = await events(connectionStream);
    for (const event of lifecycle) await connections.projectors[0].handlers[event.eventType]!(toTransportEvent(event));
    return {
      selected: (await events(`channels.ebay-seller-setup-${connectionId}`)).at(-1)!,
      activated: lifecycle.at(-1)!,
    };
  };
  const start = async () => {
    const { selected, activated } = await selectGeneration();
    await project(selected);
    await project(activated);
    advance(cadence + activationDelay / 1000);
  };
  const rows = async () =>
    (
      await f.db().query<{
        setup_generation: string;
        schedule_generation: string;
        attempt: number;
        policy_revision: string;
        due_at: Date | null;
        retired: boolean;
      }>(
        `SELECT setup_generation,schedule_generation,attempt,policy_revision,due_at,retired
      FROM channels_ebay_setup_cycles WHERE connection_id=$1 ORDER BY setup_generation`,
        [connectionId],
      )
    ).rows;
  const observations = async () =>
    (
      await f.db().query<{
        observation: ChannelHealthObservation;
      }>("SELECT observation FROM channel_health_observations WHERE connection_id=$1 AND reason_code='seller-setup' ORDER BY occurred_at", [connectionId])
    ).rows.map((row) => row.observation);
  const facts = () => events(`channels.ebay-seller-setup-eligibility-${connectionId}`);
  const disconnect = async () => {
    await r.feed.disconnectChannelConnection(target, context());
    return (await events(connectionStream)).at(-1)!;
  };
  return {
    now,
    advance,
    target,
    connectionStream,
    events,
    rows,
    read,
    runner,
    project,
    selectGeneration,
    start,
    disconnect,
    publishPolicy,
    observations,
    facts,
    connections,
    health,
    attention,
    submit,
    setup,
    r,
  };
}

/** An empty list of payment policies, which eBay does not explain. */
const unlistedPayment: SetupRead = async (url, token, signal) =>
  url.includes("payment_policy?") ? { total: 0 } : setupRead(url, token, signal);
/** eBay's answers once the chosen payment policy is gone. */
const withoutPayment: SetupRead = async (url, token, signal) => {
  if (url.endsWith("/payment_policy/payment-1")) throw new EbaySelectedItemAbsent();
  return unlistedPayment(url, token, signal);
};
const paymentGone = { item: "payment", key: "payment-1", reason: "missing" };

/** Sellers whose check is due first and cannot be claimed, all since the same microsecond. */
async function unclaimable(count: number) {
  await f.db().query(
    `WITH ghost AS (SELECT 'chn_ghost_'||lpad(n::text,2,'0') AS id FROM generate_series(1,$2::integer) n),
       bound AS (INSERT INTO channels_ebay_seller_bindings
         (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,ciphertext,tag,
          current_connection_id,credential_reference,capabilities)
         SELECT id,'acc_ghost','sandbox','v1:ebay-subject-root-v1:'||repeat(md5(id),2),'synthetic',
           decode(repeat('00',12),'hex'),'\\x00',decode(repeat('00',16),'hex'),id,id,'[]' FROM ghost),
       started AS (INSERT INTO channels_ebay_setup_lifecycle (connection_id) SELECT id FROM ghost RETURNING connection_id)
       INSERT INTO channels_ebay_setup_cycles (connection_id,setup_generation,account_id,selected_at,policy_revision,due_at)
       SELECT connection_id,1,'acc_ghost',now(),'fallback',$1::timestamptz FROM started`,
    ["2026-11-20T00:00:00.123456Z", count],
  );
}

describe("ebay-seller-setup-schedule", () => {
  it("joins producer envelopes, anchors on first activation, and never moves the anchor on active reselection", async () => {
    const h = await harness();
    expect(await h.runner().sweep()).toBe(0);
    expect(await h.rows()).toEqual([]);
    const first = await h.selectGeneration();
    expect(Date.parse(first.activated.occurredAt) - Date.parse(first.selected.occurredAt)).toBe(activationDelay);
    await h.project(first.selected);
    expect(await h.rows()).toMatchObject([{ setup_generation: "1", due_at: null, attempt: 0 }]);
    expect(await h.runner().sweep()).toBe(0);
    expect(h.read).not.toHaveBeenCalled();
    await h.project(first.activated);
    expect((await h.rows())[0].due_at?.getTime()).toBe(Date.parse(first.activated.occurredAt) + cadence * 1000);
    h.advance(50);
    const next = await h.selectGeneration(1);
    for (const event of [next.activated, next.selected, first.activated, first.selected, next.activated, next.selected])
      await h.project(event);
    expect(await h.rows()).toMatchObject([
      { setup_generation: "1", retired: true, due_at: null },
      {
        setup_generation: "2",
        retired: false,
        due_at: new Date(Date.parse(next.selected.occurredAt) + cadence * 1000),
        attempt: 0,
      },
    ]);
  });

  it("delivers the later activation first on a cold projector and rejects a stale claim before projection catches up", async () => {
    const h = await harness();
    const first = await h.selectGeneration();
    h.advance(50);
    const next = await h.selectGeneration(1);
    await h.project(next.activated);
    await h.project(next.selected);
    await h.project(first.selected);
    await h.project(first.activated);
    expect(await h.rows()).toMatchObject([
      { setup_generation: "1", retired: true },
      { setup_generation: "2", due_at: new Date(Date.parse(next.selected.occurredAt) + cadence * 1000) },
    ]);
    h.advance(cadence);
    const runner = h.runner();
    const claims = await Promise.all([runner.claim(h.target), h.runner().claim(h.target)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const third = await h.selectGeneration(2);
    expect(await runner.process(claims.find((claim) => claim !== null)!)).toBe(false);
    expect(h.read).not.toHaveBeenCalled();
    expect(await h.facts()).toEqual([]);
    await h.project(third.selected);
    const terminal = await h.disconnect();
    await h.project(terminal);
    const snapshot = await h.rows();
    for (const event of [third.activated, next.selected, third.selected, terminal]) await h.project(event);
    expect(await h.rows()).toEqual(snapshot);
    expect(snapshot.every((row) => row.retired && row.due_at === null)).toBe(true);
    h.advance(cadence);
    expect(await runner.sweep()).toBe(0);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("pins CAS attempts, retry identity, exhaustion, and both policy revision boundaries", async () => {
    const h = await harness();
    const runner = h.runner();
    await h.start();
    h.advance(-1);
    const first = await h.publishPolicy();
    expect(await runner.sweep()).toBe(0);
    expect(await h.rows()).toMatchObject([{ policy_revision: "fallback", schedule_generation: "1", attempt: 0 }]);
    h.advance(1);
    h.read.mockRejectedValue(new Error("synthetic incomplete"));
    let revision = first.revision;
    for (const [index, backoff] of [60, 300, 1800, 7200, cadence].entries()) {
      if (index === 2) revision = (await h.publishPolicy(first.documentId)).revision;
      expect(await runner.sweep()).toBe(1);
      expect(await h.rows()).toMatchObject([
        {
          policy_revision: revision,
          schedule_generation: index < 2 ? "2" : index < 4 ? "3" : "4",
          attempt: index < 4 ? index + 1 : 0,
          due_at: new Date(h.now().getTime() + backoff * 1000),
        },
      ]);
      h.advance(backoff - 1);
      expect(await runner.sweep()).toBe(0);
      h.advance(1);
    }
    const facts = (await h.facts()).map(({ payload }) => payload as { result: string; scheduleGeneration: number });
    expect(facts.map(({ result, scheduleGeneration }) => [result, scheduleGeneration])).toEqual([
      ["unknown", 2],
      ["unknown", 2],
      ["unknown", 3],
      ["unknown", 3],
      ["unknown", 3],
    ]);
    // An eBay that does not answer says nothing about the seller's setup.
    expect(await h.observations()).toEqual([]);
    h.read.mockImplementation(setupRead);
    expect(await runner.sweep()).toBe(1);
    expect((await h.observations()).at(-1)).toMatchObject({
      sourceAttempt: 1,
      sourceWorkId: healthDigest(["ebay-seller-setup", h.target.connectionId, 1, revision, 4]),
      outcome: "success",
    });
  });

  it("invalidates an in-flight old revision and settles an expired claim once without repeating transport", async () => {
    const h = await harness();
    await h.start();
    const old = h.runner();
    const claim = (await old.claim(h.target))!;
    await h.publishPolicy();
    expect(await old.process(claim)).toBe(false);
    expect(await h.facts()).toHaveLength(0);
    const revised = h.runner();
    expect(await revised.sweep()).toBe(0);
    h.advance(60);
    expect(await revised.sweep()).toBe(1);
    expect(await revised.sweep()).toBe(0);
    expect(h.read).not.toHaveBeenCalled();
    expect(await revised.readEligibility(h.target)).toMatchObject({
      result: "unknown",
      eligible: false,
      scheduleGeneration: 2,
    });
    expect(await h.rows()).toMatchObject([{ attempt: 1, schedule_generation: "2" }]);
  });

  it("drops a complete old-generation response when reselection commits before settlement", async () => {
    const h = await harness();
    await h.start();
    const observed = signal();
    const finish = signal();
    const runner = h.runner({
      ebayConnection: {
        environment: "sandbox",
        async withSellerSetupCredential(target, work, transaction) {
          try {
            return await h.r.service.withSellerSetupCredential(target, work, transaction);
          } finally {
            observed.resolve();
            await finish.promise;
          }
        },
      },
    });
    const sweep = runner.sweep();
    try {
      await Promise.race([
        observed.promise,
        sweep.then(() => {
          throw new Error("observation did not start");
        }),
      ]);
      expect(h.read).toHaveBeenCalledTimes(4);
      const reselected = await h.selectGeneration(1);
      await h.project(reselected.selected);
    } finally {
      finish.resolve();
      expect(await sweep).toBe(0);
    }
    expect(await h.facts()).toEqual([]);
    expect(await h.observations()).toEqual([]);
    expect(await h.rows()).toMatchObject([{ retired: true }, { setup_generation: "2", attempt: 0 }]);
  });

  it("retains historical anchors without arming any cycle when disconnect is delivered first", async () => {
    const h = await harness();
    const first = await h.selectGeneration();
    h.advance(50);
    const second = await h.selectGeneration(1);
    const terminal = await h.disconnect();
    for (const event of [terminal, second.activated, second.selected, first.selected, first.activated])
      await h.project(event);
    const lifecycle = await f
      .db()
      .query("SELECT first_activated_at,disconnected FROM channels_ebay_setup_lifecycle WHERE connection_id=$1", [
        h.target.connectionId,
      ]);
    expect(lifecycle.rows).toEqual([{ first_activated_at: new Date(first.activated.occurredAt), disconnected: true }]);
    expect(await h.rows()).toMatchObject([
      { setup_generation: "1", retired: true, due_at: null },
      { setup_generation: "2", retired: true, due_at: null },
    ]);
    h.advance(cadence);
    expect(await h.runner().sweep()).toBe(0);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("checks only this environment's Connections, and settles one it may not read as unknown", async () => {
    const h = await harness();
    await h.start();
    const rows = await h.rows();
    for (const environment of [null, "production" as const])
      expect(await h.runner({ ebayConnection: { ...h.r.service, environment } }).sweep()).toBe(0);
    expect(await h.rows()).toEqual(rows);
    await f
      .db()
      .query("UPDATE channels_ebay_seller_bindings SET capabilities='[]' WHERE current_connection_id=$1", [
        h.target.connectionId,
      ]);
    expect(await h.runner().sweep()).toBe(1);
    expect(await h.runner().readEligibility(h.target)).toMatchObject({ result: "unknown", eligible: false });
    expect(h.read).not.toHaveBeenCalled();
  });

  it("checks every seller in turn, one each pass, and is not stopped by one it cannot claim", async () => {
    const first = await harness();
    await first.start();
    const second = await harness("acc_second");
    await second.start();
    const third = await harness("acc_third");
    await third.start();
    const runner = first.runner();
    expect(await runner.sweep()).toBe(1);
    expect(first.read).toHaveBeenCalledTimes(4);
    const facts = async () =>
      (await Promise.all([first, second, third].map((h) => h.facts()))).map((all) => all.length);
    expect((await facts()).reduce((sum, count) => sum + count)).toBe(1);
    expect(await runner.sweep()).toBe(1);
    expect(await runner.sweep()).toBe(1);
    expect(await facts()).toEqual([1, 1, 1]);
    expect(await runner.sweep()).toBe(0);
    expect(first.read).toHaveBeenCalledTimes(12);

    first.advance(cadence);
    await f
      .db()
      .query("UPDATE channels_ebay_setup_cycles SET attempt=5,due_at=due_at-interval '1 hour' WHERE account_id=$1", [
        "acc_second",
      ]);
    expect(await runner.sweep()).toBe(1);
    expect(await runner.sweep()).toBe(1);
    expect(await facts()).toEqual([2, 1, 2]);
    await expect(runner.sweep()).rejects.toThrow("seller-setup-attempt-budget-exhausted");
  });

  it("tries a bounded number in one pass and goes on behind them in the next", async () => {
    const h = await harness();
    await h.start();
    await unclaimable(75);
    const runner = h.runner();
    expect(await runner.sweep()).toBe(0);
    expect(h.read).not.toHaveBeenCalled();
    expect(await runner.sweep()).toBe(1);
    expect(await runner.readEligibility(h.target)).toMatchObject({ result: "current" });
  });

  it("reaches a seller behind any number of due ones it cannot claim", async () => {
    const h = await harness();
    await h.start();
    await unclaimable(25);
    expect(await h.runner().sweep()).toBe(1);
    expect(await h.runner().readEligibility(h.target)).toMatchObject({ result: "current" });
    expect(await h.runner().sweep()).toBe(0);
  });
});

describe("ebay-seller-setup-reconciliation-pagination", () => {
  it.each([
    "no-baseline",
    "wrong-generation",
    "cap+1",
    "count",
    "unsafe-next",
    "deadline",
    "5xx",
    "deletion-plus-incomplete",
    "deletion",
  ])("classifies %s and authors the corresponding next due", async (mode) => {
    const h = await harness();
    await h.start();
    if (mode === "no-baseline")
      await f.db().query("DELETE FROM channels_ebay_seller_setup WHERE connection_id=$1", [h.target.connectionId]);
    if (mode === "wrong-generation")
      await f
        .db()
        .query(
          `UPDATE channels_ebay_seller_setup SET setup_generation=2, selection=jsonb_set(selection,'{setupGeneration}','2') WHERE connection_id=$1`,
          [h.target.connectionId],
        );
    h.read.mockImplementation(async (input, token, signal) => {
      const url = new URL(input);
      if (url.pathname.includes("fulfillment_policy")) {
        if (mode === "deletion-plus-incomplete") throw new Error("synthetic incomplete item");
        return { total: 1, fulfillmentPolicies: [policy("fulfillment", "renamed")] };
      }
      if (url.pathname.endsWith("/location/warehouse-1")) {
        const transport = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json(
            {
              errors: [
                {
                  errorId: 25805,
                  domain: "API_INVENTORY",
                  category: "REQUEST",
                  message: "merchantLocationKey not found.",
                },
              ],
            },
            { status: 404 },
          ),
        );
        try {
          return await readEbaySetupJson(input, token, signal);
        } finally {
          transport.mockRestore();
        }
      }
      if (!url.pathname.endsWith("/location")) return setupRead(input, token, signal);
      if (mode === "5xx" || mode === "deadline")
        throw new DOMException("synthetic refusal", mode === "deadline" ? "TimeoutError" : "NetworkError");
      if (mode === "count") return { total: 1, limit: 100, locations: [] };
      if (mode === "cap+1" || mode === "unsafe-next") {
        const offset = Number(url.searchParams.get("offset"));
        return {
          total: 4701,
          limit: 100,
          offset,
          locations: Array.from({ length: 100 }, (_, i) => location(`other-${offset + i}`)),
          next: `${mode === "cap+1" ? url.origin : "https://example.invalid"}${url.pathname}?offset=${offset + 100}&limit=100`,
        };
      }
      return { total: 0, limit: 100, locations: [] };
    });
    const runner = h.runner();
    expect(await runner.sweep()).toBe(1);
    const deletion = mode === "deletion";
    expect(await runner.readEligibility(h.target)).toMatchObject({
      eligible: false,
      result: deletion ? "attention-required" : "unknown",
    });
    expect(await h.rows()).toMatchObject([
      { attempt: deletion ? 0 : 1, due_at: new Date(h.now().getTime() + (deletion ? cadence : 60) * 1000) },
    ]);
    if (mode.endsWith("baseline") || mode === "wrong-generation") expect(h.read).not.toHaveBeenCalled();
    if (mode === "cap+1") expect(h.read).toHaveBeenCalledTimes(50);
    if (mode === "unsafe-next")
      expect(h.read.mock.calls.every(([url]) => url.startsWith("https://api.sandbox.ebay.com/"))).toBe(true);
    if (mode.startsWith("deletion"))
      expect(h.read).toHaveBeenCalledWith(
        expect.stringMatching(/\/location\/warehouse-1$/),
        expect.any(String),
        expect.any(AbortSignal),
      );
  });
});

describe("ebay-seller-setup-attention-recovery", () => {
  it("says once that a chosen policy is gone, never pauses updates for it, and clears it when it is back", async () => {
    const h = await harness();
    await h.start();
    h.read.mockImplementation(withoutPayment);
    const runner = h.runner();
    // Five days, which is more failures in a row than any other health reason is allowed.
    for (let day = 0; day < 5; day++) {
      expect(await runner.sweep()).toBe(1);
      expect(await runner.readEligibility(h.target)).toMatchObject({
        result: "attention-required",
        eligible: false,
        problems: [paymentGone],
      });
      h.advance(cadence);
    }
    expect(await h.observations()).toHaveLength(1);
    expect(await h.health.readConnectionHealth(h.target)).toMatchObject({
      systemPaused: false,
      outboundPublicationAllowed: true,
      health: { state: "degraded" },
    });
    expect(await h.attention.listOpenAttention(h.target)).toMatchObject([{ health: [{ reasonCode: "seller-setup" }] }]);
    h.read.mockImplementation(setupRead);
    expect(await runner.sweep()).toBe(1);
    const fact = await runner.readEligibility(h.target);
    expect(fact).toMatchObject({ result: "current", eligible: true });
    expect(fact).not.toHaveProperty("problems");
    expect(await h.health.readConnectionHealth(h.target)).toMatchObject({
      systemPaused: false,
      health: { reasons: [{ reasonCode: "seller-setup", state: "closed" }] },
    });
    expect(await h.attention.listOpenAttention(h.target)).toMatchObject([{ health: [] }]);

    // The same policy going again is a new problem, so the seller hears of it again.
    h.read.mockImplementation(withoutPayment);
    h.advance(cadence);
    expect(await runner.sweep()).toBe(1);
    expect(await h.attention.listOpenAttention(h.target)).toMatchObject([{ health: [{ reasonCode: "seller-setup" }] }]);
    expect(await h.health.readConnectionHealth(h.target)).toMatchObject({ systemPaused: false });
  });

  it("never calls a policy gone because eBay's list left it out", async () => {
    const h = await harness();
    await h.start();
    h.read.mockImplementation(unlistedPayment);
    expect(await h.runner().sweep()).toBe(1);
    const fact = await h.runner().readEligibility(h.target);
    expect(fact).toMatchObject({ result: "unknown" });
    expect(fact).not.toHaveProperty("problems");
    expect(await h.observations()).toEqual([]);
    expect(await h.setup(unlistedPayment).load(h.target)).toMatchObject({ problems: [], rechecking: false });
  });

  it("keeps a known problem through a policy revision until a new check decides", async () => {
    const h = await harness();
    await h.start();
    const runner = h.runner();
    h.read.mockImplementation(withoutPayment);
    expect(await runner.sweep()).toBe(1);
    await h.publishPolicy();
    h.advance(cadence);
    const problems = async () => (await h.setup(withoutPayment).load(h.target)).problems;
    const claim = (await runner.claim(h.target))!;
    expect(claim.scheduleGeneration).toBe(3);
    expect(await problems()).toEqual([paymentGone]);
    h.read.mockRejectedValue(new DOMException("synthetic outage", "NetworkError"));
    expect(await runner.process(claim)).toBe(true);
    expect(await runner.readEligibility(h.target)).toMatchObject({ result: "unknown", problems: [paymentGone] });
    h.read.mockImplementation(setupRead);
    h.advance(60);
    expect(await runner.sweep()).toBe(1);
    expect(await problems()).toEqual([]);
  });

  it("checks right away when the seller fixed it on eBay and opens the page", async () => {
    const h = await harness();
    await h.start();
    const runner = h.runner();
    h.read.mockImplementation(withoutPayment);
    expect(await runner.sweep()).toBe(1);
    const checkedAt = h.now().getTime();
    const due = async () => (await h.rows())[0]!.due_at!.getTime();
    expect(await h.setup(withoutPayment).load(h.target)).toMatchObject({ problems: [paymentGone], rechecking: false });
    expect(await due()).toBe(checkedAt + cadence * 1000);
    h.advance(20);
    // Opened again and again, it still asks eBay at most once a minute.
    for (let open = 0; open < 2; open++)
      expect(await h.setup().load(h.target)).toMatchObject({ problems: [], rechecking: true });
    expect(await due()).toBe(checkedAt + 60_000);
    h.advance(40);
    h.read.mockImplementation(setupRead);
    expect(await runner.sweep()).toBe(1);
    expect(await runner.readEligibility(h.target)).toMatchObject({ result: "current" });
    expect(await h.attention.listOpenAttention(h.target)).toMatchObject([{ health: [] }]);
    expect(await h.setup().load(h.target)).toMatchObject({ problems: [], rechecking: false });
    expect(await due()).toBe(h.now().getTime() + cadence * 1000);
  });

  it.each([
    ["finishes", 2],
    ["never finishes", 4],
  ] as const)("checks once more when the seller fixes it while a check runs that %s", async (end, attempts) => {
    const h = await harness();
    await h.start();
    const runner = h.runner();
    h.read.mockImplementation(withoutPayment);
    expect(await runner.sweep()).toBe(1);
    h.advance(cadence);
    // Late in its tries, so the usual next one would be hours away.
    await f.db().query("UPDATE channels_ebay_setup_cycles SET attempt=$1", [attempts - 1]);
    const claim = (await runner.claim(h.target))!;
    expect(await h.setup().load(h.target)).toMatchObject({ problems: [], rechecking: true });
    if (end === "finishes") expect(await runner.process(claim)).toBe(true);
    else {
      h.advance(61);
      expect(await runner.sweep()).toBe(1);
    }
    expect(await runner.readEligibility(h.target)).toMatchObject({ problems: [paymentGone] });
    expect((await h.rows())[0]!.due_at!.getTime()).toBe(h.now().getTime() + 60_000);
    h.read.mockImplementation(setupRead);
    h.advance(60);
    expect(await runner.sweep()).toBe(1);
    expect(await runner.readEligibility(h.target)).toMatchObject({ result: "current" });
    expect((await h.rows())[0]!.due_at!.getTime()).toBe(h.now().getTime() + cadence * 1000);
  });

  it("does not say it is checking when no check will run", async () => {
    const h = await harness();
    await h.start();
    h.read.mockImplementation(withoutPayment);
    expect(await h.runner().sweep()).toBe(1);
    await f.db().query("UPDATE channels_ebay_setup_cycles SET due_at=NULL");
    expect(await h.setup().load(h.target)).toMatchObject({ problems: [paymentGone], rechecking: false });
  });

  it.each(["the save", "the check"])("leaves no old problem behind when %s commits first", async (first) => {
    const h = await harness();
    await h.start();
    h.read.mockImplementation(withoutPayment);
    const observed = signal();
    const settle = signal();
    const sweep = h
      .runner({
        ebayConnection: {
          environment: "sandbox",
          async withSellerSetupCredential(target, work, transaction) {
            const result = await h.r.service.withSellerSetupCredential(target, work, transaction);
            observed.resolve();
            await settle.promise;
            return result;
          },
        },
      })
      .sweep();
    await observed.promise;
    // The save is inside its transaction, reading eBay's lists, while the check goes on to record.
    const reading = signal();
    const save = signal();
    const saving = h
      .setup(async (...request) => {
        reading.resolve();
        await save.promise;
        return setupRead(...request);
      })
      .select(h.target, choice(1), context());
    await reading.promise;
    try {
      if (first === "the save") {
        save.resolve();
        await saving;
        settle.resolve();
        expect(await sweep).toBe(0);
      } else {
        settle.resolve();
        expect(await sweep).toBe(1);
        expect(await h.attention.listOpenAttention(h.target)).toMatchObject([
          { health: [{ reasonCode: "seller-setup" }] },
        ]);
        h.advance(1);
        save.resolve();
        await saving;
      }
    } finally {
      settle.resolve();
      save.resolve();
    }
    expect(await h.setup().load(h.target)).toMatchObject({
      selection: { setupGeneration: 2 },
      problems: [],
      rechecking: false,
    });
    for (const open of await h.attention.listOpenAttention(h.target)) expect(open.health).toEqual([]);
    await h.project((await h.events(`channels.ebay-seller-setup-${h.target.connectionId}`)).at(-1)!);
    expect(await h.rows()).toMatchObject([{ retired: true }, { setup_generation: "2", retired: false, attempt: 0 }]);
    expect(await h.runner().readEligibility(h.target)).toBeNull();
  });

  it("keeps what eBay last said while eBay does not answer, and never calls that a problem", async () => {
    const h = await harness();
    await h.start();
    const runner = h.runner();
    const outage = new DOMException("synthetic outage", "NetworkError");
    h.read.mockRejectedValue(outage);
    for (const wait of [60, 300, 1800, 7200, cadence]) {
      expect(await runner.sweep()).toBe(1);
      h.advance(wait);
    }
    const silent = await runner.readEligibility(h.target);
    expect(silent).toMatchObject({ result: "unknown" });
    expect(silent).not.toHaveProperty("problems");
    expect(await h.observations()).toEqual([]);
    expect((await h.setup().load(h.target)).problems).toEqual([]);
    h.read.mockImplementation(withoutPayment);
    expect(await runner.sweep()).toBe(1);
    h.read.mockRejectedValue(outage);
    h.advance(cadence);
    expect(await runner.sweep()).toBe(1);
    expect(await runner.readEligibility(h.target)).toMatchObject({ result: "unknown", problems: [paymentGone] });
    expect(await h.observations()).toHaveLength(1);
  });

  it("tells the seller what is wrong and clears it as soon as they choose again", async () => {
    const h = await harness();
    await h.start();
    h.read.mockImplementation(withoutPayment);
    expect(await h.runner().sweep()).toBe(1);
    expect((await h.setup(withoutPayment).load(h.target)).problems).toEqual([paymentGone]);
    // Without a full answer the page still shows what the check found.
    const partly: SetupRead = async (url, token, signal) => {
      if (url.includes("payment_policy")) throw new Error("synthetic incomplete");
      return setupRead(url, token, signal);
    };
    expect((await h.setup(partly).load(h.target)).problems).toEqual([paymentGone]);
    h.advance(60);
    await h.setup().select(h.target, choice(1), context());
    expect((await h.setup().load(h.target)).problems).toEqual([]);
    expect(await h.attention.listOpenAttention(h.target)).toMatchObject([{ health: [] }]);
    expect((await h.observations()).map(({ outcome }) => outcome)).toEqual(["failure", "success"]);
  });

  it("leaves the attention open when the seller saves a location eBay has turned off", async () => {
    const h = await harness();
    await h.start();
    const shut: SetupRead = async (url, token, signal) =>
      url.includes("/location")
        ? { total: 1, limit: 100, locations: [{ ...location(), merchantLocationStatus: "DISABLED" }] }
        : setupRead(url, token, signal);
    h.read.mockImplementation(shut);
    expect(await h.runner().sweep()).toBe(1);
    h.advance(60);
    await h.setup(shut).select(h.target, choice(1), context());
    expect((await h.setup(shut).load(h.target)).problems).toEqual([
      { item: "location", key: "warehouse-1", reason: "unusable" },
    ]);
    expect(await h.attention.listOpenAttention(h.target)).toMatchObject([{ health: [{ reasonCode: "seller-setup" }] }]);
  });

  it("submits current while seller-paused without mutating or resuming the seller lifecycle", async () => {
    const h = await harness();
    await h.start();
    h.read.mockImplementation(withoutPayment);
    const runner = h.runner();
    expect(await runner.sweep()).toBe(1);
    const before = await h.attention.listOpenAttention(h.target);
    expect(before).toMatchObject([{ health: [{ reasonCode: "seller-setup" }] }]);
    await h.connections.pauseChannelConnection(h.target, context());
    const lifecycle = await h.events(h.connectionStream);
    h.read.mockImplementation(setupRead);
    h.advance(cadence);
    expect(await runner.sweep()).toBe(1);
    expect(await runner.readEligibility(h.target)).toMatchObject({ result: "current" });
    expect(h.submit).toHaveBeenCalledTimes(2);
    expect(h.submit.mock.calls.at(-1)?.[0]).toMatchObject({ outcome: "success" });
    expect(await h.observations()).toHaveLength(1);
    expect(await h.attention.listOpenAttention(h.target)).toEqual(before);
    expect(await h.events(h.connectionStream)).toEqual(lifecycle);
  });
});
