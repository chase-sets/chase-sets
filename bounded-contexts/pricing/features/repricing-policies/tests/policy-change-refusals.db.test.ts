import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  createPostgresEventStore,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import type { PricingApiEnv } from "../../../api";
import { createRepricingPolicyActivationServices } from "../api/activation";
import {
  createRepricingConfigurationWriter,
  createRepricingStandingEpochStore,
  repricingHaltConfigurationKey,
  repricingPolicyConfigurationKey,
  repricingStandingKey,
  type RepricingStanding,
} from "../api/configuration";
import { createRepricingPolicyRoutes } from "../api/route";
import { createRepricingPolicyRuntime } from "../api/runtime";
import { evaluationOwnerIdentity } from "../../repricing-engine/api/evaluation-owner-inputs";
import { createRepricingEngineRuntime } from "../../repricing-engine/api/runtime";
import type { RepricingDryRunBody } from "../../repricing-engine/api/dry-run";
import { dryRunBody, dryRunContext } from "../../repricing-engine/tests/dry-run-fixture";
import { economicsNeverResolved } from "../../repricing-engine/tests/round-capture-fixture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_7910";
const nul = "\u0000";
const rule = dryRunBody.rules[0]!;
const withDirective = (directive: object) => ({
  ...dryRunBody,
  name: "Synthetic",
  rules: [{ conditions: [], directive: { ...rule.directive, ...directive } }],
});
const listings = (count: number) =>
  Array.from({ length: count }, (_, index) => `lst_${String(index).padStart(26, "0")}`);

describeDb("policy changes that cannot be stored", () => {
  let snapshots: MultiContextTestSnapshots<"pricing"> | undefined;
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "synthetic_policy_refusals", {
      pricing: (db) => db.query(pricingModule.schemaSql),
    });
  });
  beforeEach(async () => {
    pool = (await snapshots!.restore()).pricing;
  });
  afterAll(async () => snapshots?.close());

  function host(store: Pick<PostgresEventStore, "appendToStreamInTransaction"> = createPostgresEventStore({ pool })) {
    const eventStore = { ...createPostgresEventStore({ pool }), ...store };
    const standing: RepricingStanding = {
      async source() {
        const { incarnation } = await evaluationOwnerIdentity(pool, "pricing");
        return {
          incarnation,
          epochs: createRepricingStandingEpochStore({ pool, sourceIncarnation: incarnation, consumers: [] }),
        };
      },
    };
    const configuration = createRepricingConfigurationWriter({ pool, eventStore, standing });
    const services = {
      ...createRepricingPolicyRuntime({ eventStore, db: pool, configuration, goalAdoptions: async () => [] }),
      ...createRepricingPolicyActivationServices({ eventStore, pool, configuration }),
      // No projection runs here; the route only asks whether the policy exists.
      getAccountRepricingPolicy: async () => ({}) as never,
    };
    const app = new Hono<PricingApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId, permissions: ["pricing.view", "pricing.manage"] } as never);
      c.set("context", dryRunContext as never);
      await next();
    });
    app.route("/policies", createRepricingPolicyRoutes(services));
    app.onError((_, c) => c.json({ error: { code: "internal" } }, 500));
    const post = (path: string, body: unknown, key?: string) =>
      app.request(`/policies${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
        body: JSON.stringify(body),
      });
    const captured = () => configuration.captureAccount(pool, accountId, "installed");
    const standingStatus = async () =>
      (await (await standing.source()).epochs.status(repricingStandingKey(accountId))).status;
    return { app, post, services, configuration, captured, standingStatus };
  }
  async function dryRun(body: RepricingDryRunBody = dryRunBody) {
    const engine = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    const run = await engine.enqueueDryRun({ sellerAccountId: accountId, body }, dryRunContext);
    expect(await engine.processNextDryRunJob({ claimOwnerId: "synthetic_refusal", claimTtlMs: 30_000 })).toBe(1);
    return run!.dryRunId;
  }
  async function policy(name = "Synthetic") {
    const created = await host().post("", { dryRunId: await dryRun(), name }, `create-${name}`);
    expect(created.status).toBe(201);
    return ((await created.json()) as { state: { policyId: string } }).state.policyId;
  }
  const recorded = async () => ({
    requests: (
      await pool.query("SELECT key, requested_revision FROM pricing_repricing_configuration_requests ORDER BY 1, 2")
    ).rows,
    heads: (await pool.query("SELECT * FROM pricing_repricing_configuration_heads ORDER BY key")).rows,
    events: (await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM event_store_events")).rows,
  });
  const consumed = async (dryRunId: string) =>
    (
      await pool.query<{ consumed_at: string | null }>(
        "SELECT consumed_at FROM pricing_repricing_dry_runs WHERE dry_run_id = $1",
        [dryRunId],
      )
    ).rows[0]!.consumed_at;

  /** What a release without the refusal left behind: a request recorded and closing, whose event never fits the store. */
  async function leaveStuck(path: string, body: unknown, key: string) {
    const failing = host({
      appendToStreamInTransaction: async () => {
        throw new Error("synthetic append failure");
      },
    });
    expect((await failing.post(path, body, key)).status).toBe(500);
    const row = (
      await pool.query<{ prepared: string }>(
        "SELECT prepared FROM pricing_repricing_configuration_requests WHERE request_key = $1",
        [key],
      )
    ).rows[0]!;
    const prepared = row.prepared.replaceAll("Waiting name", "Waiting\\u0000name");
    expect(prepared).not.toBe(row.prepared);
    await pool.query(
      "UPDATE pricing_repricing_configuration_requests SET prepared = $2, prepared_hash = $3 WHERE request_key = $1",
      [key, prepared, createHash("sha256").update(prepared).digest("hex")],
    );
    expect(await failing.standingStatus()).toBe("PENDING");
    await expect(failing.captured()).rejects.toThrow("Pricing standing is closing.");
  }

  it.each<[string, unknown]>([
    ["a null character in the name", { ...dryRunBody, name: `Syn${nul}thetic` }],
    ["half a character in the name", { ...dryRunBody, name: "Synthetic \ud83d" }],
    [
      "a category id",
      { ...dryRunBody, name: "Synthetic", scope: { kind: "catalog-filter", categoryIds: [`c${nul}t`] } },
    ],
    ["a listing id", { ...dryRunBody, name: "Synthetic", scope: { kind: "listing-set", listingIds: [`l${nul}t`] } }],
    ["an excluded listing id", { ...dryRunBody, name: "Synthetic", excludedListingIds: [`l${nul}t`] }],
    ["a pause reason", withDirective({ terminal: { kind: "pause", reason: `No${nul}price` } })],
    [
      "a rule's category",
      {
        ...dryRunBody,
        name: "Synthetic",
        rules: [{ ...rule, conditions: [{ type: "category", categoryId: `c${nul}t` }] }, rule],
      },
    ],
    ["a field no rule reads", withDirective({ rounding: { mode: "none", note: nul } })],
    ["a name over the size limit", { ...dryRunBody, name: "x".repeat(EVENT_STORE_MAX_PAYLOAD_BYTES) }],
    [
      "a name whose bytes are over the size limit",
      { ...dryRunBody, name: "é".repeat(EVENT_STORE_MAX_PAYLOAD_BYTES / 2) },
    ],
    [
      "too many listings",
      { ...dryRunBody, name: "Synthetic", scope: { kind: "listing-set", listingIds: listings(3000) } },
    ],
    ["too many excluded listings", { ...dryRunBody, name: "Synthetic", excludedListingIds: listings(3000) }],
  ])("refuses a revision with %s and records nothing", async (_, body) => {
    const policyId = await policy();
    const { post, captured, standingStatus } = host();
    const before = await recorded();
    for (let repeat = 0; repeat < 2; repeat++) {
      const response = await post(`/${policyId}/revise`, body, "synthetic-refused");
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "validation_failed" } });
    }
    expect(await recorded()).toEqual(before);
    expect(await standingStatus()).toBe("OPEN");
    expect((await captured()).policies).toHaveLength(1);
    // The key was never taken, so the corrected change may use it.
    const corrected = await post(`/${policyId}/revise`, { ...dryRunBody, name: "Corrected" }, "synthetic-refused");
    expect(corrected.status).toBe(200);
  });

  it("refuses a new policy whose name cannot be stored and keeps its preview usable", async () => {
    const { post, standingStatus } = host();
    const dryRunId = await dryRun();
    for (const name of [`Syn${nul}thetic`, "x".repeat(EVENT_STORE_MAX_PAYLOAD_BYTES)]) {
      const before = await recorded();
      const response = await post("", { dryRunId, name }, "synthetic-create");
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "validation_failed" } });
      expect(await recorded()).toEqual(before);
      expect(await consumed(dryRunId)).toBeNull();
    }
    expect((await post("", { dryRunId, name: "Synthetic" }, "synthetic-create")).status).toBe(201);
    expect(await standingStatus()).toBe("OPEN");
  });

  it("refuses a new policy whose previewed listings do not fit", async () => {
    const dryRunId = await dryRun({ ...dryRunBody, scope: { kind: "listing-set", listingIds: listings(3000) } });
    const response = await host().post("", { dryRunId, name: "Synthetic" });
    expect(response.status).toBe(400);
    expect(await consumed(dryRunId)).toBeNull();
    expect((await recorded()).heads).toEqual([]);
  });

  it("stores the largest change the event store takes, and refuses one byte more", async () => {
    const policyId = await policy();
    const { post } = host();
    expect((await post(`/${policyId}/revise`, { ...dryRunBody, name: "x" }, "synthetic-small")).status).toBe(200);
    const small = await pool.query<{ payload: object }>(
      "SELECT payload FROM event_store_events WHERE event_type = 'pricing.repricing-policy.revised'",
    );
    const room = EVENT_STORE_MAX_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(small.rows[0]!.payload));
    expect((await post(`/${policyId}/revise`, { ...dryRunBody, name: "x".repeat(room + 2) })).status).toBe(400);
    expect((await post(`/${policyId}/revise`, { ...dryRunBody, name: "x".repeat(room + 1) })).status).toBe(200);
  });

  it("frees an account whose revision waits for good, with a change to the same policy", async () => {
    const policyId = await policy();
    await leaveStuck(`/${policyId}/revise`, { ...dryRunBody, name: "Waiting name" }, "synthetic-stuck");
    const { app, post, captured, standingStatus, services } = host();
    expect(await (await app.request("/policies/configuration-requests")).json()).toHaveLength(1);
    expect((await post(`/${policyId}/revise`, { ...dryRunBody, name: "Good name" }, "synthetic-good")).status).toBe(
      200,
    );
    expect(await standingStatus()).toBe("OPEN");
    expect((await captured()).policies).toMatchObject([{ state: { name: "Good name" } }]);
    expect(await services.listConfigurationRequests(accountId)).toEqual([]);
  });

  it.each(["halt", "another policy", "the same request again"] as const)(
    "frees an account whose revision waits for good, with %s",
    async (change) => {
      const policyId = await policy();
      const other = await policy("Other");
      await leaveStuck(`/${policyId}/revise`, { ...dryRunBody, name: "Waiting name" }, "synthetic-stuck");
      const { post, captured, standingStatus, configuration, services } = host();
      const response =
        change === "halt"
          ? await post("/halt", { engaged: true })
          : change === "another policy"
            ? await post(`/${other}/pause`, {})
            : await post(`/${policyId}/revise`, { ...dryRunBody, name: "Waiting name" }, "synthetic-stuck");
      // The waiting change is told apart from one that was saved.
      expect(response.status).toBe(change === "the same request again" ? 409 : 200);
      expect(await standingStatus()).toBe("OPEN");
      expect((await captured()).policies).toContainEqual(
        expect.objectContaining({ state: expect.objectContaining({ policyId, name: "Synthetic" }) }),
      );
      expect(await services.listConfigurationRequests(accountId)).toEqual([]);
      const status = await services.getPolicyConfigurationStatus(accountId, policyId);
      expect(status).toMatchObject({ installedState: { name: "Synthetic" }, request: { status: "applied" } });
      expect(status.installedRevision).toBe(status.requestedRevision);
      await expect(configuration.captureAccount(pool, accountId, "competitor")).resolves.toBeDefined();
    },
  );

  it.each(["halt", "a new policy", "the same request again"] as const)(
    "frees an account whose new policy waits for good, with %s",
    async (change) => {
      const stuck = await dryRun();
      await leaveStuck("", { dryRunId: stuck, name: "Waiting name" }, "synthetic-stuck");
      const { post, captured, standingStatus, services } = host();
      const response =
        change === "halt"
          ? await post("/halt", { engaged: true })
          : change === "a new policy"
            ? await post("", { dryRunId: await dryRun(), name: "Good name" })
            : await post("", { dryRunId: stuck, name: "Waiting name" }, "synthetic-stuck");
      expect(response.status).toBe(change === "halt" ? 200 : change === "a new policy" ? 201 : 409);
      if (change === "the same request again")
        expect(await response.json()).toEqual({ error: { code: "dry_run_required" } });
      expect(await standingStatus()).toBe("OPEN");
      expect((await captured()).policies).toHaveLength(change === "a new policy" ? 1 : 0);
      expect(await services.listConfigurationRequests(accountId)).toEqual([]);
      // Nothing keeps the preview of the refused policy usable, so a seller looks at current prices first.
      expect(await consumed(stuck)).not.toBeNull();
    },
  );

  it("leaves a storable change that waits alone", async () => {
    const policyId = await policy();
    const failing = host({
      appendToStreamInTransaction: async () => {
        throw new Error("synthetic append failure");
      },
    });
    const body = { ...dryRunBody, name: "Waiting name" };
    expect((await failing.post(`/${policyId}/revise`, body, "synthetic-waits")).status).toBe(500);
    const { post, services, standingStatus } = host();
    expect((await post("/halt", { engaged: true })).status).toBe(200);
    expect(await services.listConfigurationRequests(accountId)).toMatchObject([{ requestKey: "synthetic-waits" }]);
    expect(await standingStatus()).toBe("PENDING");
    expect((await post(`/${policyId}/revise`, body, "synthetic-waits")).status).toBe(200);
    expect(await standingStatus()).toBe("OPEN");
  });

  it("finds a change that waits for good behind more than a page of storable ones", async () => {
    const policyId = await policy();
    await leaveStuck(`/${policyId}/revise`, { ...dryRunBody, name: "Waiting name" }, "synthetic-stuck");
    const prepared = JSON.stringify({ append: { streamId: "synthetic", events: [] }, state: {} });
    await pool.query(
      `INSERT INTO pricing_repricing_configuration_heads
         (key, seller_account_id, creation_revision, requested_revision, installed_revision)
       SELECT 'pricing.repricing-activation:' || $1 || ':' || n, $1, 0, 1, 0 FROM generate_series(1, 205) AS n`,
      [accountId],
    );
    await pool.query(
      `INSERT INTO pricing_repricing_configuration_requests
         (key, requested_revision, request_key, fingerprint, prepared, prepared_hash, receipt, seller_account_id)
       SELECT 'pricing.repricing-activation:' || $1 || ':' || n, 1, 'storable-' || n, '{}', $2, $3,
         jsonb_build_object('requestKey', 'storable-' || n, 'requestedRevision', 1, 'status', 'accepted-pending'), $1
       FROM generate_series(1, 205) AS n`,
      [accountId, prepared, createHash("sha256").update(prepared).digest("hex")],
    );
    const { post, services } = host();
    expect((await post("/halt", { engaged: true })).status).toBe(200);
    expect(await services.getPolicyConfigurationStatus(accountId, policyId)).toMatchObject({
      installedState: { name: "Synthetic" },
      request: { status: "applied" },
    });
    // The storable ones still wait for their own installation.
    const waiting = await pool.query(
      "SELECT 1 FROM pricing_repricing_configuration_heads WHERE installed_revision < requested_revision",
    );
    expect(waiting.rows).toHaveLength(205);
  });

  it("clears again when an earlier clearing did not finish", async () => {
    const policyId = await policy();
    await leaveStuck(`/${policyId}/revise`, { ...dryRunBody, name: "Waiting name" }, "synthetic-stuck");
    const store = createPostgresEventStore({ pool });
    const interrupted = host({
      appendToStreamInTransaction: async (client, input) => {
        if (!input.events.length) throw new Error("synthetic interruption");
        return store.appendToStreamInTransaction(client, input);
      },
    });
    expect((await interrupted.post("/halt", { engaged: true })).status).toBe(200);
    expect(await interrupted.standingStatus()).toBe("PENDING");
    const { post, captured, standingStatus } = host();
    expect((await post("/halt", { engaged: false })).status).toBe(200);
    expect(await standingStatus()).toBe("OPEN");
    expect((await captured()).policies).toMatchObject([{ state: { policyId, name: "Synthetic" } }]);
  });

  it("still takes a halt when a waiting change cannot be cleared", async () => {
    const policyId = await policy();
    await leaveStuck(`/${policyId}/revise`, { ...dryRunBody, name: "Waiting name" }, "synthetic-stuck");
    await pool.query("UPDATE pricing_repricing_configuration_requests SET prepared_hash = 'x' WHERE request_key = $1", [
      "synthetic-stuck",
    ]);
    const { post, services } = host();
    expect((await post("/halt", { engaged: true })).status).toBe(200);
    expect(await services.getHalt(accountId)).toMatchObject({ engaged: true });
    expect(
      (
        await pool.query("SELECT 1 FROM pricing_repricing_configuration_heads WHERE key = $1", [
          repricingHaltConfigurationKey(accountId),
        ])
      ).rows,
    ).toHaveLength(1);
  });

  it("edits shipping terms with the revision it told, also after a change that recorded no event", async () => {
    const policyId = await policy();
    const { app, post, services } = host();
    const terms = async () =>
      ((await (await app.request(`/policies/${policyId}`)).json()) as { shippingTerms: { revision: number }[] })
        .shippingTerms[0]!;
    // Resuming an active policy changes nothing, so only its configuration revision moves.
    expect((await post(`/${policyId}/resume`, {})).status).toBe(200);
    const told = (await terms()).revision;
    expect(told).toBeGreaterThan((await services.loadOwnedRepricingPolicy(policyId, accountId))!.version);
    const edit = (revision: number, costAbove: string) => ({
      revision,
      ruleIndex: 0,
      enabled: true,
      threshold: "5.00",
      costBelow: "0.00",
      costAbove,
    });
    const answers = await Promise.all(
      ["0.65", "0.75"].map((cost) => post(`/${policyId}/shipping-terms`, edit(told, cost), `shipping-${cost}`)),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await post(`/${policyId}/shipping-terms`, edit(told, "0.85"), "shipping-late")).status).toBe(409);
    const next = (await terms()).revision;
    expect((await post(`/${policyId}/shipping-terms`, edit(next, "0.85"), "shipping-next")).status).toBe(200);
    expect(await terms()).toMatchObject({ costAbove: "0.85", revision: next + 1 });
    const head = await pool.query<{ installed_revision: number }>(
      "SELECT installed_revision FROM pricing_repricing_configuration_heads WHERE key = $1",
      [repricingPolicyConfigurationKey(accountId, policyId)],
    );
    expect(head.rows[0]!.installed_revision).toBe(next + 1);
  });
});
