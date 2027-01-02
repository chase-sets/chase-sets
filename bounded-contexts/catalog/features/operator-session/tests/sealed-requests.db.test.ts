import { createHash } from "node:crypto";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { afterEach, expect, it, vi } from "vitest";
import { requestEvents } from "../../../tests/request-events";
import { proposeProviderScopeMapping, reviewProviderScopeMappings } from "../../provider-scope-mapping/api/route";
import { CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX } from "../../provider-scope-mapping/domain/domain";
import { buildProviderScopeMappingProjectionHandlers } from "../../provider-scope-mapping/read-model/projection";
import { buildSourceObservationProjectionHandlers } from "../../source-observations/read-model/projection";
import { gatherMergeCandidates } from "../../source-observations/tests/gathered-merge-candidates.test-support";
import { operatorSessionPublicRoutes } from "../api/route";
import { operatorOrigins } from "../domain/extension/protocol";
import { sealedPartHeader } from "../domain/extension/sealed-products/answer-contract";
import { setNameRequestHeader } from "../domain/extension/set-names/request";
import { describeDb, useOperatorSessionDatabase } from "./db-fixture";
import { composeSealedProducts } from "./sealed-product-db-fixture";
import { salvage, sealedPost, sealedRoutePath } from "./sealed-product-observation-fixture";
import { grantBearer, routePath, setNameEntry, setNamePost, testContext } from "./set-name-observation-fixture";

const unit = salvage.cases[0]!;
const detail = unit.detail;
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const origin = operatorOrigins.staging;
const turn = { claimOwnerId: "synthetic-sealed-worker", claimTtlMs: 1_000 };
const failureLines = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls
    .map(([line]) => (typeof line === "string" ? (JSON.parse(line) as Record<string, unknown>) : null))
    .filter((line) => line?.operation === "catalog.extension-child.failed");
const complete = (productCount: number, ...partDigests: string[]) =>
  JSON.stringify({ kind: "complete", partDigests, productCount, verifiedEmpty: productCount === 0 });

describeDb("durable Scope Sync sealed requests", () => {
  const db = useOperatorSessionDatabase("durable_sealed_request");
  afterEach(() => vi.restoreAllMocks());
  async function harness() {
    const pool = db();
    const { services, store } = await composeSealedProducts(pool);
    await pool.query(
      `UPDATE catalog_provider_integration_profile_versions SET active = false, lifecycle = 'deprecated'
       WHERE provider_key = 'scryfall' AND profile_key = 'mtg-card-print-reference-data'`,
    );
    const app = operatorSessionPublicRoutes(services.operatorSession);
    const headers = { Authorization: `Bearer ${grantBearer}`, "Content-Type": "application/json" };
    const scopeId = "scope-sealed-request";
    await pool.query(
      `INSERT INTO catalog_scope_records (scope_record_id, product_domain, scope_kind, reference_type_key,
        reference_record_id, reference_record_key, name, lifecycle_status)
        VALUES ($1, 'magic', 'expansion', 'set', $1, $1, 'Different Catalog name', 'active')`,
      [scopeId],
    );
    const { mappingId } = await proposeProviderScopeMapping(
      services.providerScopeMappings,
      {
        scopeRecordId: scopeId,
        providerKey: "tcgplayer",
        unitKey: unit.unitKey,
        coordinates: { productLineId: String(detail.productLineId), setName: "synthetic-provider-clean-name" },
        autoAccept: true,
      },
      testContext,
    );
    const handlers = buildProviderScopeMappingProjectionHandlers(pool);
    for (const event of await store.readStream({
      streamId: `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}${mappingId}`,
    }))
      await handlers[event.eventType]!(toTransportEvent(event));
    const entry = setNameEntry(detail.productLineId, detail.setId, {
      name: detail.setName,
      cleanSetName: "synthetic-provider-clean-name",
    });
    const scope = {
      scopeVersion: "catalog-sync-scope-v2" as const,
      productDomain: "magic",
      reference: { kind: "expansion" as const, scopeRecordId: scopeId },
      providerParticipation: { requiredUnitKeys: [unit.unitKey] },
    };
    const preview = () => services.sourceObservations.previewCatalogSyncScope({ scope, context: testContext });
    expect(await preview()).toMatchObject({
      status: "blocked",
      blockers: [expect.objectContaining({ code: "sealed-request-coordinates-unavailable" })],
    });
    expect(
      (
        await app.request(origin + routePath, {
          method: "POST",
          headers,
          body: JSON.stringify(setNamePost(detail.productLineId, [entry])),
        })
      ).status,
    ).toBe(200);
    expect(await preview()).toMatchObject({
      status: "ready",
      units: [
        {
          childExecutionScope: {
            execution: "extension-sealed-products",
            setId: String(detail.setId),
            setName: detail.setName,
          },
        },
      ],
    });
    const batchInput = {
      context: testContext,
      selection: { mode: "ids" as const, scopeRecordIds: [scopeId] },
      budget: { maxScopesPerTurn: 1 },
    };
    const plan = await services.scopeSyncBatches.preview(batchInput);
    expect(plan).toMatchObject({ status: "ready", providerUnitTotals: { tcgplayer: 1 } });
    const batch = await services.scopeSyncBatches.confirm({ ...batchInput, planFingerprint: plan.planFingerprint });
    await services.sourceObservations.processNextIntegrationJob(turn);
    const polled = await app.request(origin + "/observation-requests/current?version=2", { headers });
    const { request } = await polled.json();
    expect(request).toMatchObject({
      kind: "sealed-products",
      productLineId: detail.productLineId,
      setNameId: detail.setId,
      searchName: detail.setName,
    });
    const send = (body: string, partIndex?: number) =>
      app.request(origin + sealedRoutePath, {
        method: "POST",
        body,
        headers: {
          ...headers,
          [setNameRequestHeader]: request.requestId,
          ...(partIndex === undefined ? {} : { [sealedPartHeader]: String(partIndex) }),
        },
      });
    const snapshot = () => services.scopeSyncBatches.get({ batchId: batch.batchId, context: testContext });
    const events = async () =>
      (
        await pool.query(
          `SELECT event_type FROM event_store_events WHERE event_type IN
       ('catalog.source-observation.recorded', 'catalog.merge-candidate.created',
        'catalog.operator-session.sealed-product-observations-admitted') ORDER BY global_position`,
        )
      ).rows;
    async function settle() {
      await services.sourceObservations.processNextIntegrationJob(turn);
      return snapshot();
    }
    return { pool, send, snapshot, settle, events, mappingId, services, scope, store };
  }

  it("admits a complete manifest once and settles its mapped child and batch", async () => {
    const h = await harness();
    const part = JSON.stringify(sealedPost());
    const manifest = complete(1, digest(part));
    expect((await h.send(manifest)).status).toBe(409);
    const wrong = sealedPost();
    wrong.products[0]!.setId++;
    expect((await h.send(JSON.stringify(wrong), 0)).status).toBe(409);
    const staged = await h.send(part, 0);
    expect(await staged.json()).toEqual({ kind: "part", partIndex: 0 });
    expect((await h.send(part + " ", 0)).status).toBe(409);
    expect((await h.send(part, 1)).status).toBe(409);
    expect((await h.send(complete(1, digest(part + " ")))).status).toBe(409);
    expect((await h.send(complete(0))).status).toBe(409);
    expect(await h.events()).toEqual([]);
    expect(await h.snapshot()).toMatchObject({ status: "running" });

    await h.pool.query(`CREATE FUNCTION refuse_sealed_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.receipt->>'kind' = 'complete' THEN RAISE EXCEPTION 'synthetic receipt failure'; END IF;
      RETURN NEW; END $$`);
    await h.pool.query(`CREATE TRIGGER refuse_sealed_receipt BEFORE UPDATE ON catalog_set_name_requests
      FOR EACH ROW EXECUTE FUNCTION refuse_sealed_receipt()`);
    expect((await h.send(manifest)).status).toBe(503);
    expect(await h.events()).toEqual([]);
    await h.pool.query("DROP TRIGGER refuse_sealed_receipt ON catalog_set_name_requests");
    const acks = await Promise.all([h.send(manifest), h.send(manifest)]);
    expect(acks.map((ack) => ack.status)).toEqual([200, 200]);
    const [first, replay] = await Promise.all(acks.map((ack) => ack.json()));
    expect(first).toMatchObject({ kind: "complete", productCount: 1, recorded: 1, candidateCount: 1, exclusions: [] });
    expect(replay).toEqual(first);
    expect(await (await h.send(part, 0)).json()).toEqual({ kind: "part", partIndex: 0 });
    expect((await h.send(manifest + " ")).status).toBe(409);
    expect(await h.events()).toHaveLength(3);
    expect(await h.settle()).toMatchObject({ status: "completed", units: [{ state: "completed" }] });
    expect(
      await h.services.sourceObservations.previewCatalogSyncScope({ scope: h.scope, context: testContext }),
    ).toMatchObject({ status: "ready" });
  });

  it("names the events of an answer only once its transaction has kept them", async () => {
    const h = await harness();
    const part = JSON.stringify(sealedPost());
    const manifest = complete(1, digest(part));
    expect((await h.send(part, 0)).status).toBe(200);
    // The answer is written in a savepoint. Only the COMMIT of the lock transaction around it fails.
    await h.pool.query(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic commit failure'; END $$`);
    await h.pool.query(`CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON catalog_set_name_requests
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
    const refused = await requestEvents(h.pool, () => h.send(manifest));
    expect(refused).toMatchObject({ result: { status: 503 }, named: [], kept: [] });

    await h.pool.query("DROP TRIGGER refuse_commit ON catalog_set_name_requests");
    const accepted = await requestEvents(h.pool, () => h.send(manifest));
    expect(accepted.result.status).toBe(200);
    expect(accepted.kept).toHaveLength(3);
    expect(accepted.named).toEqual(accepted.kept);
  });

  it("keeps placing the products when candidates are built again without the extension's request", async () => {
    const h = await harness();
    const part = JSON.stringify(sealedPost());
    expect((await h.send(part, 0)).status).toBe(200);
    expect(await (await h.send(complete(1, digest(part)))).json()).toMatchObject({ candidateCount: 1, exclusions: [] });
    const { rows } = await h.pool.query<{ stream_id: string }>(
      "SELECT DISTINCT stream_id FROM event_store_events WHERE event_type = 'catalog.source-observation.recorded'",
    );
    const handlers = buildSourceObservationProjectionHandlers(h.pool);
    for (const { stream_id: streamId } of rows)
      for (const event of await h.store.readStream({ streamId }))
        await handlers[event.eventType]?.(toTransportEvent(event));

    // The mapping holds the clean set name; the recorded product names the set in full.
    const { candidates, exclusions } = await gatherMergeCandidates(h.pool, testContext);
    expect(candidates).toHaveLength(1);
    expect(exclusions).toEqual([]);
  });

  it("settles verified empty without writing observations or candidates", async () => {
    const h = await harness();
    expect((await h.send(JSON.stringify({ ...JSON.parse(complete(0)), verifiedEmpty: false }))).status).toBe(400);
    expect(await (await h.send(complete(0))).json()).toMatchObject({
      kind: "complete",
      productCount: 0,
      verifiedEmpty: true,
    });
    expect(await h.events()).toEqual([]);
    expect(await h.settle()).toMatchObject({ status: "completed", units: [{ state: "completed" }] });
  });

  it("records and logs the code the extension reports for a failed sealed child", async () => {
    const h = await harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = JSON.stringify({
      kind: "failure",
      code: "provider-response-unqualified",
      endpointCode: "invalid-response",
    });
    // A close whose COMMIT fails logs nothing; only the committed retry does.
    await h.pool.query(`CREATE FUNCTION refuse_failure_receipt() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN IF NEW.receipt->>'kind' = 'failure' THEN RAISE EXCEPTION 'synthetic receipt failure'; END IF;
      RETURN NEW; END $fn$`);
    await h.pool.query(`CREATE CONSTRAINT TRIGGER refuse_failure_receipt AFTER UPDATE ON catalog_set_name_requests
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_failure_receipt()`);
    expect((await h.send(failure)).status).toBe(503);
    expect(failureLines(warn)).toEqual([]);
    expect(await h.snapshot()).toMatchObject({ status: "running" });
    await h.pool.query("DROP TRIGGER refuse_failure_receipt ON catalog_set_name_requests");
    expect(await (await h.send(failure)).json()).toEqual(JSON.parse(failure));
    expect(await h.settle()).toMatchObject({
      status: "failed",
      units: [{ state: "failed", errorMessage: "provider-response-unqualified" }],
    });
    const job = (
      await h.pool.query<{ job_id: string; error_message: string }>(
        "SELECT job_id, error_message FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'extension-sealed-products'",
      )
    ).rows;
    expect(job).toEqual([{ job_id: expect.any(String), error_message: "provider-response-unqualified" }]);
    expect(failureLines(warn)).toEqual([
      {
        operation: "catalog.extension-child.failed",
        jobId: job[0]!.job_id,
        jobKind: "extension-sealed-products",
        unitKey: unit.unitKey,
        failureCode: "provider-response-unqualified",
        reason: "extension-reported",
        endpointCode: "invalid-response",
      },
    ]);
  });

  it("fails the child at once, as reported by the extension, when the extension broke before it had a result", async () => {
    const h = await harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = { kind: "failure", code: "extension-unavailable", endpointCode: null };
    expect(await (await h.send(JSON.stringify(failure))).json()).toEqual(failure);
    expect(await h.settle()).toMatchObject({
      status: "failed",
      units: [{ state: "failed", errorMessage: "extension-unavailable" }],
    });
    expect(failureLines(warn)).toEqual([
      expect.objectContaining({ failureCode: "extension-unavailable", reason: "extension-reported" }),
    ]);
  });

  // The extension sends no failure after a part: only a browser that stops storing its pairing
  // breaks that late, and it then stops sending. So the attempt's own limit settles the child.
  it("refuses a failure once a part is staged, and closes the child when the attempt runs out", async () => {
    const h = await harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await h.send(JSON.stringify(sealedPost()), 0)).status).toBe(200);
    const refused = await h.send(
      JSON.stringify({ kind: "failure", code: "extension-unavailable", endpointCode: null }),
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ code: "observation-manifest-mismatch" });
    expect(await h.settle()).toMatchObject({ status: "running" });
    await h.pool.query(
      "UPDATE catalog_set_name_requests SET attempt_until = clock_timestamp() WHERE closed_at IS NULL",
    );
    // One turn closes the child. The batch settles once its own claim from the turn above has expired.
    await expect
      .poll(() => h.settle(), { interval: 250, timeout: 15_000 })
      .toMatchObject({
        status: "failed",
        units: [{ state: "failed", errorMessage: "extension-unavailable" }],
      });
    expect(failureLines(warn)).toEqual([
      expect.objectContaining({ failureCode: "extension-unavailable", reason: "deadline-expired" }),
    ]);
    expect(await h.events()).toEqual([]);
  });

  it("keeps and logs the value-free response shape the extension reports", async () => {
    const h = await harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const responseShape = [
      { stage: "search", path: "results[].results[].customAttributes.number", issue: "invalid_type", received: "null" },
    ];
    const failure = JSON.stringify({
      kind: "failure",
      code: "provider-response-unqualified",
      endpointCode: "invalid-response",
      responseShape,
    });
    expect(await (await h.send(failure)).json()).toEqual(JSON.parse(failure));
    expect(await h.settle()).toMatchObject({ status: "failed" });
    const receipts = (
      await h.pool.query<{ receipt: unknown }>(
        "SELECT receipt FROM catalog_set_name_requests WHERE closed_at IS NOT NULL",
      )
    ).rows;
    expect(receipts).toEqual([{ receipt: JSON.parse(failure) }]);
    expect(failureLines(warn)).toEqual([
      expect.objectContaining({
        failureCode: "provider-response-unqualified",
        endpointCode: "invalid-response",
        responseShape,
      }),
    ]);
    // The job keeps the same value-free detail, so it can be read without the log.
    const results = (
      await h.pool.query<{ result: { outcomes: unknown[] } }>(
        "SELECT result FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'extension-sealed-products'",
      )
    ).rows;
    expect(results.map(({ result }) => result.outcomes)).toEqual([
      [
        expect.objectContaining({
          status: "failed",
          reason: "provider-response-unqualified",
          extensionFailure: { origin: "extension-reported", endpointCode: "invalid-response", responseShape },
        }),
      ],
    ]);
  });

  it("refuses a canonical revocation after staging even before the projection catches up", async () => {
    const h = await harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const part = JSON.stringify(sealedPost());
    expect((await h.send(part, 0)).status).toBe(200);
    await reviewProviderScopeMappings(
      h.services.providerScopeMappings,
      { intent: "revoke", mappingIds: [h.mappingId], reason: "Synthetic revocation" },
      testContext,
    );
    expect(await h.services.providerScopeMappings.getMapping(h.mappingId)).toMatchObject({ review_status: "accepted" });
    expect((await h.send(complete(1, digest(part)))).status).toBe(409);
    expect(await h.events()).toEqual([]);
    expect(await h.settle()).toMatchObject({
      status: "failed",
      units: [{ state: "failed", errorMessage: "extension-request-stale" }],
    });
    expect(failureLines(warn)).toEqual([
      expect.objectContaining({
        jobKind: "extension-sealed-products",
        unitKey: unit.unitKey,
        failureCode: "extension-request-stale",
        reason: "recheck-refused",
      }),
    ]);
  });
});
