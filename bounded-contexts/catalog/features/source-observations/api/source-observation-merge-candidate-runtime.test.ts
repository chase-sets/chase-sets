import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { assertBoundedStreamReadContract, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { describe, expect, it, vi } from "vitest";
import { normalizedObservation } from "../../../support/test-support/source-observation-fixtures";
import type { SourceObservationListRow } from "../read-model/queries";
import type { ProviderScopeMappingRow } from "../../provider-scope-mapping/read-model/queries";
import {
  decideSourceObservation,
  evolveSourceObservation,
  initialSourceObservationState,
  type SourceObservationMagicCardPrintNormalized,
} from "../domain/domain";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
} from "../domain/catalog-merge-candidate";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
  type CatalogItemState,
} from "../../catalog-items/domain/domain";
import type {
  CatalogMergeCandidateEvent,
  CatalogMergeCandidateReviewSnapshot,
} from "../domain/catalog-merge-candidate";
import { buildCatalogMergeCandidatesFromObservations } from "./promotion/catalog-merge-candidate-matcher";
import { catalogProviderProfileVersionIngestionUnitKey } from "./provider-integration-profiles";
import { planCatalogMergeCandidateSplit } from "./promotion/catalog-merge-candidate-review-command-payloads";
import {
  CatalogMergeCandidateRekeyRefusal,
  createSourceObservationMergeCandidateRuntime,
} from "./source-observation-merge-candidate-runtime";
import { staticCatalogProviderIntegrationProfileVersions } from "./source-observation-runtime-contracts";
import { catalogMergeCandidateStreamId, sourceObservationStreamId } from "./source-observation-stream-identity";
import { requireCatalogProviderSourceObservation } from "./promotion/provider-source-observation-normalizer";
import { YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY } from "./providers/ygoprodeck/adapter";
import { ygoprodeckYugiohCardReferenceSourceObservationMappingContract } from "./providers/ygoprodeck/executable-mapping-contract";
import type { SourceObservationRouteServices } from "./route";
import { buildApp } from "./route-modules/route-test-harness";

const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_reviewer", forAccountId: "acc_catalog" },
  trace: {},
} as EventStoreContext;

const splitReadSiteId =
  "bounded-contexts/catalog/features/source-observations/api/source-observation-merge-candidate-runtime.ts#readStream#1";

describe("source observation merge candidate bounded stream contracts", () => {
  it.each(["promoted", "rejected"] as const)(
    "preserves an identical %s candidate on extension reposts and continues admitting new products",
    async (terminal) => {
      const harness = createHarness(true);
      const first = await harness.generate();
      const candidate = first.candidates[0]!;
      const streamId = catalogMergeCandidateStreamId(candidate.candidateId);
      const state = harness.streams.get(streamId)!.reduce(
        (state, event) =>
          evolveCatalogMergeCandidate(state, {
            type: event.eventType,
            data: event.payload,
          } as CatalogMergeCandidateEvent),
        initialCatalogMergeCandidateState,
      );
      const events = decideCatalogMergeCandidate(state, {
        ...(terminal === "promoted"
          ? { type: "PromoteCatalogMergeCandidate", promotedAt: "2026-11-15T00:00:00.000Z" }
          : { type: "IgnoreCatalogMergeCandidate", ignoredAt: "2026-11-15T00:00:00.000Z" }),
        reason: "Reviewed synthetic source membership",
        actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      });
      await harness.eventStore.appendToStream({
        streamId,
        expectedVersion: 1,
        context,
        events: events.map((event) => ({ eventType: event.type, payload: event.data })),
      });
      const terminalHistory = [...harness.streams.get(streamId)!];
      const options = { preserveUnchangedTerminalCandidates: true };
      const repeated = await harness.runtime.persistCatalogMergeCandidatesFromObservations(
        [...harness.observations].reverse().map((row) => ({ ...row, observed_at: "2026-11-15T01:00:00.000Z" })),
        context,
        options,
      );
      expect(repeated.candidates.map((entry) => entry.candidateId)).toEqual([candidate.candidateId]);
      expect(harness.streams.size).toBe(1);
      expect(harness.streams.get(streamId)).toEqual(terminalHistory);

      const newObservation = observationRow("obs_new_product", "sv2-new");
      const newRow = { ...newObservation, normalized: { ...pokemonFacts(newObservation), cardNumber: "55" } };
      const mixed = await harness.runtime.persistCatalogMergeCandidatesFromObservations(
        [...harness.observations, newRow],
        context,
        options,
      );
      expect(mixed.exclusions).toEqual([]);
      expect(mixed.candidates).toHaveLength(2);
      expect(harness.streams.size).toBe(2);
      expect(harness.streams.get(streamId)).toEqual(terminalHistory);

      for (const changedRows of [
        harness.observations.slice(0, 1),
        harness.observations.map((row) => ({ ...row, source_record_hash: "changed-source-hash" })),
        harness.observations.map((row) => ({ ...row, source_mapping_fingerprint: "changed-mapping" })),
      ]) {
        await expect(
          harness.runtime.persistCatalogMergeCandidatesFromObservations(changedRows, context, options),
        ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
      }
      await expect(
        harness.runtime.persistCatalogMergeCandidatesFromObservations(harness.observations, context),
      ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
      expect(harness.streams.get(streamId)).toEqual(terminalHistory);
    },
  );

  it("reconciles immediate extension reposts from canonical members without waiting for projections", async () => {
    const harness = createHarness(true);
    const first = await harness.generate();
    const query = harness.db.query.bind(harness.db);
    vi.spyOn(harness.db, "query").mockImplementation(async (sql, params) => {
      if (sql.includes("FROM catalog_source_observations")) throw new Error("projection-not-caught-up");
      return query(sql, params);
    });
    const repeated = await harness.runtime.persistCatalogMergeCandidatesFromObservations(harness.observations, context);
    expect(repeated.candidates.map((candidate) => candidate.candidateId)).toEqual(
      first.candidates.map((candidate) => candidate.candidateId),
    );
    expect(harness.streams.size).toBe(first.candidates.length);
  });
  it("refreshes rather than recreates a candidate, reading its stream once", async () => {
    const harness = createHarness();
    const first = await harness.generate();
    expect(first.exclusions).toEqual([]);
    const candidate = first.candidates[0]!;
    const streamId = catalogMergeCandidateStreamId(candidate.candidateId);
    harness.resync("job_sync_2");
    await harness.generate();
    expect(harness.streams.get(streamId)).toHaveLength(2);

    const readStream = vi.spyOn(harness.eventStore, "readStream");
    harness.resync("job_sync_3");
    await harness.generate();

    expect(harness.streams.get(streamId)?.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.refreshed",
      "catalog.merge-candidate.refreshed",
    ]);
    expect(readStream.mock.calls.filter(([request]) => request.streamId === streamId)).toHaveLength(1);
  });

  it("reads and writes a set's candidates a few at a time, and starts no write after one fails", async () => {
    const rows = Array.from({ length: 12 }, (_, index) => {
      const row = observationRow(`obs_${index}`, `sv2-${index}`);
      return { ...row, normalized: { ...pokemonFacts(row), name: `Card ${index}`, cardNumber: String(index + 1) } };
    });
    const harness = createPersistenceHarness(rows);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const { eventStore } = harness.deps;
    const running = { reads: 0, appends: 0 };
    const most = { reads: 0, appends: 0 };
    const counted = async <T>(kind: keyof typeof running, call: () => Promise<T>) => {
      most[kind] = Math.max(most[kind], ++running[kind]);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await call();
      } finally {
        running[kind] -= 1;
      }
    };
    const read = eventStore.readStream.bind(eventStore);
    vi.spyOn(eventStore, "readStream").mockImplementation((input) => counted("reads", () => read(input)));
    const append = eventStore.appendToStream.bind(eventStore);
    let refuseAppend = 5;
    const appends = vi.spyOn(eventStore, "appendToStream").mockImplementation((input) =>
      counted("appends", async () => {
        if (--refuseAppend === 0) throw new Error("connection lost");
        return append(input);
      }),
    );

    await expect(runtime.persistCatalogMergeCandidatesFromObservations(rows, context)).rejects.toThrow(
      "connection lost",
    );
    expect(running).toEqual({ reads: 0, appends: 0 });
    // The two writes beside the failed one finish; the other candidates wait for the next attempt.
    expect(appends.mock.calls.length).toBeLessThanOrEqual(7);
    expect(harness.streams.size).toBe(appends.mock.calls.length - 1);

    appends.mockClear();
    const saved = harness.streams.size;
    const result = await runtime.persistCatalogMergeCandidatesFromObservations(rows, context);
    expect(appends).toHaveBeenCalledTimes(rows.length - saved);
    expect(harness.streams.size).toBe(rows.length);
    expectPersistedOracle(harness, result);
    expect(most).toEqual({ reads: 3, appends: 3 });
  });

  it(`${splitReadSiteId} rejects an existing split candidate with history beyond the bound`, async () => {
    const harness = createHarness();
    const generated = await harness.generate();
    expect(generated.exclusions).toEqual([]);
    const generatedCandidate = generated.candidates[0]!;
    // A candidate each of whose members carries its own reference, so a split of the second member
    // plans: the harness's generated candidate shares one reference between its members.
    const original = await harness.seedCandidate("cand_separable", {
      ...generatedCandidate.snapshot,
      proposedExternalCatalogItemReferences: generatedCandidate.snapshot.membership.map((member) => ({
        providerKey: member.providerKey,
        externalKey: member.externalKey,
      })),
    });
    const splitObservationId = original.snapshot.membership[1]!.observationId;
    const planned = planCatalogMergeCandidateSplit(original.candidateId, original.snapshot, [splitObservationId]);
    if (!planned.ok) {
      throw new Error(`Expected a separable candidate, got ${planned.blocker}.`);
    }
    const splitCandidateId = planned.plan.splitCandidateId;
    const splitStreamId = catalogMergeCandidateStreamId(splitCandidateId);
    const expectedVersion = original.version;
    await harness.eventStore.appendToStream({
      streamId: splitStreamId,
      expectedVersion: "no_stream",
      context,
      events: [
        { eventType: "catalog.test.split-reserved", payload: { sequence: 1 } },
        { eventType: "catalog.test.split-reserved", payload: { sequence: 2 } },
      ],
    });

    const readStream = vi.spyOn(harness.eventStore, "readStream");
    await expect(
      harness.services.splitCatalogMergeCandidate({
        candidateId: original.candidateId,
        expectedVersion,
        splitObservationIds: [splitObservationId],
        reason: "Separate conflicting observations",
        context,
      }),
    ).rejects.toThrow("Split Catalog Merge Candidate already exists.");

    assertBoundedStreamReadContract({
      streamId: splitStreamId,
      bound: 1,
      historyLength: 2,
      requests: readStream.mock.calls
        .map(([request]) => request)
        .filter((request) => request.streamId === splitStreamId),
    });
  });
});

describe("source observation merge candidate version-bound promote", () => {
  it("approves a fresh conflict-resolving snapshot with the supplied review evidence", async () => {
    const harness = createHarness();
    const generated = (await harness.generate()).candidates[0]!;
    const candidate = await harness.seedCandidate("cand_conflicting", {
      ...generated.snapshot,
      conflicts: [
        {
          code: "name-conflict",
          severity: "blocking",
          message: "Choose name",
          fieldPath: "name",
          observationIds: [generated.snapshot.membership[0]!.observationId],
          existingValue: "Old",
          proposedValue: "New",
        },
      ],
    });
    const conflictResolutions = [
      {
        conflictCode: "name-conflict",
        fieldPath: "name",
        observationIds: [generated.snapshot.membership[0]!.observationId],
        chosenValue: "New",
        reason: "Correct printed name",
      },
    ];
    const result = await harness.services.promoteCatalogMergeCandidate({
      candidateId: candidate.candidateId,
      expectedVersion: candidate.version,
      reason: "Approve reviewed candidate",
      conflictResolutions,
      context,
    });
    expect(result.status).toBe("promoted");
    const events = harness.streams.get(catalogMergeCandidateStreamId(candidate.candidateId))!;
    expect(events.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.promoted",
    ]);
    expect(events.at(-1)?.payload).toMatchObject({
      audit: {
        reason: "Approve reviewed candidate",
        conflictResolutions,
        actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      },
    });
  });

  it.each(["refresh", "edit", "split"] as const)(
    "refuses promote after a competing %s before load without approving the newer snapshot",
    async (change) => {
      const harness = createHarness();
      const generated = (await harness.generate()).candidates[0]!;
      const candidate =
        change === "split"
          ? await harness.seedCandidate("cand_promote_split", {
              ...generated.snapshot,
              proposedExternalCatalogItemReferences: generated.snapshot.membership.map((member) => ({
                providerKey: member.providerKey,
                externalKey: member.externalKey,
              })),
            })
          : generated;
      const streamId = catalogMergeCandidateStreamId(candidate.candidateId);
      const expectedVersion = harness.streams.get(streamId)!.length;
      if (change === "refresh") {
        harness.resync("job_sync_2");
        await harness.generate();
      } else if (change === "edit")
        await harness.services.updateCatalogMergeCandidate({
          candidateId: candidate.candidateId,
          expectedVersion,
          edit: { catalogItemId: "cat_competing" },
          reason: "Competing edit",
          context,
        });
      else
        await harness.services.splitCatalogMergeCandidate({
          candidateId: candidate.candidateId,
          expectedVersion,
          splitObservationIds: [candidate.snapshot.membership[1]!.observationId],
          reason: "Competing split",
          context,
        });
      const before = [...harness.streams.get(streamId)!];
      const app = buildApp({
        promoteCatalogMergeCandidate: harness.services.promoteCatalogMergeCandidate,
      } as SourceObservationRouteServices);

      const response = await app.request(
        `/source-observations/admin/merge-candidates/${candidate.candidateId}/promote`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Approve reviewed snapshot", expectedVersion }),
        },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "stale_merge_candidate" } });
      expect(harness.streams.get(streamId)).toEqual(before);
    },
  );

  it("refuses promote after a competing edit between load and append, preserving only the winning write", async () => {
    const harness = createHarness();
    const candidate = (await harness.generate()).candidates[0]!;
    const streamId = catalogMergeCandidateStreamId(candidate.candidateId);
    const expectedVersion = harness.streams.get(streamId)!.length;
    const append = harness.eventStore.appendToStream.bind(harness.eventStore);
    vi.spyOn(harness.eventStore, "appendToStream").mockImplementationOnce(async (input) => {
      await harness.services.updateCatalogMergeCandidate({
        candidateId: candidate.candidateId,
        expectedVersion,
        edit: { catalogItemId: "cat_competing" },
        reason: "Competing edit",
        context,
      });
      return append(input);
    });

    await expect(
      harness.services.promoteCatalogMergeCandidate({
        candidateId: candidate.candidateId,
        expectedVersion,
        reason: "Approve reviewed snapshot",
        context,
      }),
    ).rejects.toMatchObject({ code: "stale_merge_candidate" });
    expect(harness.streams.get(streamId)!.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.updated",
    ]);
    const promoted = await harness.services.promoteCatalogMergeCandidate({
      candidateId: candidate.candidateId,
      expectedVersion: expectedVersion + 1,
      reason: "Approve fresh snapshot",
      context,
    });
    expect(promoted.status).toBe("promoted");
    expect(promoted.snapshot?.matches.catalogItemId).toBe("cat_competing");
    expect(harness.streams.get(streamId)!.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.updated",
      "catalog.merge-candidate.promoted",
    ]);
  });

  it("keeps the domain refusal for an ineligible candidate at the matching version", async () => {
    const harness = createHarness();
    const candidate = (await harness.generate()).candidates[0]!;
    await harness.services.ignoreCatalogMergeCandidate({
      candidateId: candidate.candidateId,
      reason: "Reject candidate",
      context,
    });
    const streamId = catalogMergeCandidateStreamId(candidate.candidateId);
    const expectedVersion = harness.streams.get(streamId)!.length;
    await expect(
      harness.services.promoteCatalogMergeCandidate({
        candidateId: candidate.candidateId,
        expectedVersion,
        reason: "Approve reviewed snapshot",
        context,
      }),
    ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
    expect(harness.streams.get(streamId)).toHaveLength(expectedVersion);
  });
});

describe("a candidate left in the Scope of a series", () => {
  // Earlier rules could place a card in the Scope of its series; its set is mapped since.
  async function leftInSeries() {
    const row = observationRow("obs_tcgdex_054", "sv2-054");
    const inSeries = { ...acceptedScopeMapping(), scope_record_id: "scope_series" };
    const mappings = [inSeries];
    const harness = createPersistenceHarness([row], mappings);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const importSet = async () => {
      const result = await runtime.persistCatalogMergeCandidatesFromObservations([row], context, {
        preserveTerminalProviderReplays: true,
      });
      harness.project();
      return result.candidates[0]!.candidateId;
    };
    const old = await importSet();
    mappings.splice(0, 1, { ...inSeries, set_id: null, set_name: null, series_id: "swsh" }, acceptedScopeMapping());
    const history = (candidateId: string) => [...harness.streams.get(catalogMergeCandidateStreamId(candidateId))!];
    const statuses = () => Object.fromEntries(harness.states().map((state) => [state.id, state.status]));
    return { harness, runtime, importSet, old, history, statuses };
  }

  it("stays open beside the candidate in its set's Scope until an operator ignores it, and then stays ignored", async () => {
    const { runtime, importSet, old, history, statuses } = await leftInSeries();
    const oldHistory = history(old);

    const inSet = await importSet();
    expect(inSet).not.toBe(old);
    expect(statuses()).toEqual({ [old]: "ready", [inSet]: "ready" });
    expect(history(old)).toEqual(oldHistory);

    const setHistory = history(inSet);
    await runtime.services.ignoreCatalogMergeCandidate({
      candidateId: old,
      reason: "The card has a candidate in the Scope of its set.",
      context,
    });
    expect(history(inSet)).toEqual(setHistory);

    await expect(importSet()).resolves.toBe(inSet);
    expect(statuses()).toEqual({ [old]: "rejected", [inSet]: "ready" });
  });

  it("doesn't change once it was promoted", async () => {
    const { harness, runtime, importSet, old, history } = await leftInSeries();
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(old), {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed card.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    const promoted = history(old);

    await importSet();
    await expect(
      runtime.services.ignoreCatalogMergeCandidate({ candidateId: old, reason: "Left in the series.", context }),
    ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
    expect(history(old)).toEqual(promoted);
  });
});

describe("source observation merge candidate update and split", () => {
  it("applies an update's edit to the stored snapshot at the version the page read", async () => {
    const harness = createHarness();
    const original = (await harness.generate()).candidates[0]!;
    const streamId = catalogMergeCandidateStreamId(original.candidateId);
    const factKey = Object.keys(original.snapshot.proposedCatalogItemFacts).find(
      (key) => typeof original.snapshot.proposedCatalogItemFacts[key] === "string",
    )!;

    const result = await harness.services.updateCatalogMergeCandidate({
      candidateId: original.candidateId,
      expectedVersion: harness.streams.get(streamId)!.length,
      edit: { catalogItemId: "cat_corrected", factOverrides: [{ key: factKey, value: "Corrected" }] },
      reason: "Correct the candidate",
      context,
    });

    expect(result.snapshot?.matches.catalogItemId).toBe("cat_corrected");
    expect(result.snapshot?.proposedCatalogItemFacts[factKey]).toBe("Corrected");
    expect(result.snapshot?.membership).toEqual(original.snapshot.membership);
    expect(result.snapshot?.fieldProvenance).toContainEqual(
      expect.objectContaining({ fieldPath: `catalogItem.${factKey}`, confidence: "manual" }),
    );
  });

  it("refuses an update or split from a read the candidate has moved on from", async () => {
    const harness = createHarness();
    const original = (await harness.generate()).candidates[0]!;
    const readVersion = harness.streams.get(catalogMergeCandidateStreamId(original.candidateId))!.length;
    harness.resync("job_sync_2");
    await harness.generate();

    await expect(
      harness.services.updateCatalogMergeCandidate({
        candidateId: original.candidateId,
        expectedVersion: readVersion,
        edit: {},
        reason: "Correct the candidate",
        context,
      }),
    ).rejects.toMatchObject({ code: "stale_merge_candidate" });
    await expect(
      harness.services.splitCatalogMergeCandidate({
        candidateId: original.candidateId,
        expectedVersion: readVersion,
        splitObservationIds: [original.snapshot.membership[1]!.observationId],
        reason: "Separate observations",
        context,
      }),
    ).rejects.toMatchObject({ code: "stale_merge_candidate" });
  });

  it("refuses an edit that corrects a fact the candidate has no text value for", async () => {
    const harness = createHarness();
    const original = (await harness.generate()).candidates[0]!;

    await expect(
      harness.services.updateCatalogMergeCandidate({
        candidateId: original.candidateId,
        expectedVersion: harness.streams.get(catalogMergeCandidateStreamId(original.candidateId))!.length,
        edit: { factOverrides: [{ key: "notAFact", value: "Invented" }] },
        reason: "Add a fact",
        context,
      }),
    ).rejects.toMatchObject({ code: "edit_fact_not_editable" });
  });
});

describe("source observation merge candidate edit", () => {
  it("switches the promotion intent, edits the product mapping and drops references by index", async () => {
    const harness = createHarness();
    const original = (await harness.generate()).candidates[0]!;
    const streamId = catalogMergeCandidateStreamId(original.candidateId);

    const result = await harness.services.updateCatalogMergeCandidate({
      candidateId: original.candidateId,
      expectedVersion: harness.streams.get(streamId)!.length,
      edit: {
        promotionIntent: "link-existing-catalog-item",
        catalogItemId: " cat_charizard ",
        productIds: ["prod_a", " prod_b", "prod_a", " "],
        droppedExternalCatalogItemReferenceIndexes: [0],
        droppedExternalProductReferenceIndexes: [0],
      },
      reason: "Link the existing Catalog Item",
      context,
    });

    expect(result.snapshot?.promotionIntent).toBe("link-existing-catalog-item");
    expect(result.snapshot?.matches).toEqual({ catalogItemId: "cat_charizard", productIds: ["prod_a", "prod_b"] });
    expect(result.snapshot?.proposedExternalCatalogItemReferences).toEqual(
      original.snapshot.proposedExternalCatalogItemReferences.slice(1),
    );
    expect(result.snapshot?.proposedExternalProductReferences).toEqual(
      original.snapshot.proposedExternalProductReferences.slice(1),
    );
    expect(result.snapshot?.fieldProvenance).toEqual(original.snapshot.fieldProvenance);
  });

  it("keeps the stored candidate for an empty edit, and replaces a corrected fact's provenance once", async () => {
    const harness = createHarness();
    const original = (await harness.generate()).candidates[0]!;
    const streamId = catalogMergeCandidateStreamId(original.candidateId);

    const kept = await harness.services.updateCatalogMergeCandidate({
      candidateId: original.candidateId,
      expectedVersion: harness.streams.get(streamId)!.length,
      edit: {},
      reason: "Confirm the candidate",
      context,
    });
    expect(kept.snapshot).toEqual(original.snapshot);

    const factKey = Object.keys(original.snapshot.proposedCatalogItemFacts).find(
      (key) => typeof original.snapshot.proposedCatalogItemFacts[key] === "string",
    )!;
    let corrected = kept;
    for (const value of ["Corrected once", "Corrected twice"]) {
      corrected = await harness.services.updateCatalogMergeCandidate({
        candidateId: original.candidateId,
        expectedVersion: corrected.version,
        edit: { factOverrides: [{ key: factKey, value }] },
        reason: "Correct the fact",
        context,
      });
    }
    const entries = corrected.snapshot!.fieldProvenance.filter((entry) => entry.fieldPath === `catalogItem.${factKey}`);
    expect(entries).toEqual([
      expect.objectContaining({
        value: "Corrected twice",
        confidence: "manual",
        observationId: original.snapshot.membership[0]!.observationId,
        evidence: { operatorCorrection: true },
      }),
    ]);

    // Promotion carries the corrected value.
    const promoted = await harness.services.promoteCatalogMergeCandidate({
      candidateId: original.candidateId,
      expectedVersion: harness.streams.get(streamId)!.length,
      reason: "Promote the corrected candidate",
      context,
    });
    expect(promoted.status).toBe("promoted");
    expect(promoted.snapshot?.proposedCatalogItemFacts[factKey]).toBe("Corrected twice");
  });
});

describe("source observation merge candidate review commands under concurrent writes", () => {
  async function separableCandidate(harness: ReturnType<typeof createHarness>) {
    const generated = (await harness.generate()).candidates[0]!;
    // Each member carries its own reference, so a split of the second member plans.
    const original = await harness.seedCandidate("cand_separable", {
      ...generated.snapshot,
      proposedExternalCatalogItemReferences: generated.snapshot.membership.map((member) => ({
        providerKey: member.providerKey,
        externalKey: member.externalKey,
      })),
    });
    const splitObservationId = original.snapshot.membership[1]!.observationId;
    const planned = planCatalogMergeCandidateSplit(original.candidateId, original.snapshot, [splitObservationId]);
    if (!planned.ok) throw new Error(`Expected a separable candidate, got ${planned.blocker}.`);
    return {
      ...original,
      streamId: catalogMergeCandidateStreamId(original.candidateId),
      splitObservationId,
      splitStreamId: catalogMergeCandidateStreamId(planned.plan.splitCandidateId),
    };
  }

  const split = (
    harness: ReturnType<typeof createHarness>,
    candidate: Awaited<ReturnType<typeof separableCandidate>>,
    expectedVersion: number,
  ) =>
    harness.services.splitCatalogMergeCandidate({
      candidateId: candidate.candidateId,
      expectedVersion,
      splitObservationIds: [candidate.splitObservationId],
      reason: "Separate observations",
      context,
    });

  const ignore = (harness: ReturnType<typeof createHarness>, candidateId: string) =>
    harness.services.ignoreCatalogMergeCandidate({ candidateId, reason: "Not a Catalog Item", context });

  it("commits a split and its split candidate together", async () => {
    const harness = createHarness();
    const candidate = await separableCandidate(harness);

    const result = await split(harness, candidate, candidate.version);

    expect(result.snapshot?.membership.map((member) => member.observationId)).not.toContain(
      candidate.splitObservationId,
    );
    expect(result.splitCandidate?.snapshot?.membership.map((member) => member.observationId)).toEqual([
      candidate.splitObservationId,
    ]);
    expect(harness.streams.get(candidate.splitStreamId)).toHaveLength(1);
  });

  it("refuses a split whose candidate changed before the append as stale, saves no split candidate, and splits at the fresh version", async () => {
    const harness = createHarness();
    const candidate = await separableCandidate(harness);
    const appendToStreams = harness.eventStore.appendToStreams!.bind(harness.eventStore);
    vi.spyOn(harness.eventStore, "appendToStreams").mockImplementationOnce(async (inputs) => {
      // Another review updates the candidate between this split's read and its append.
      await harness.services.updateCatalogMergeCandidate({
        candidateId: candidate.candidateId,
        expectedVersion: candidate.version,
        edit: {},
        reason: "Concurrent review",
        context,
      });
      return appendToStreams(inputs);
    });

    await expect(split(harness, candidate, candidate.version)).rejects.toMatchObject({
      code: "stale_merge_candidate",
    });
    expect(harness.streams.get(candidate.splitStreamId) ?? []).toHaveLength(0);
    expect(harness.streams.get(candidate.streamId)!.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.updated",
    ]);

    const retried = await split(harness, candidate, candidate.version + 1);
    expect(retried.version).toBe(candidate.version + 2);
    expect(harness.streams.get(candidate.splitStreamId)).toHaveLength(1);
  });

  it("refuses a split that loses to another split after its read as stale, and the route answers 409", async () => {
    const harness = createHarness();
    const candidate = await separableCandidate(harness);
    const readStream = harness.eventStore.readStream.bind(harness.eventStore);
    let competed = false;
    vi.spyOn(harness.eventStore, "readStream").mockImplementation(async (request) => {
      if (request.streamId === candidate.splitStreamId && !competed) {
        // Another review splits the same member off between this split's read of the candidate
        // and its look for an existing split candidate.
        competed = true;
        await split(harness, candidate, candidate.version);
      }
      return readStream(request);
    });
    const app = buildApp({
      splitCatalogMergeCandidate: harness.services.splitCatalogMergeCandidate,
    } as unknown as SourceObservationRouteServices);

    const response = await app.request(`/source-observations/admin/merge-candidates/${candidate.candidateId}/split`, {
      method: "POST",
      body: JSON.stringify({
        reason: "Separate observations",
        expectedVersion: candidate.version,
        splitObservationIds: [candidate.splitObservationId],
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "stale_merge_candidate" } });
    // Only the winning split's events: the parent's split and the one split candidate's creation.
    expect(harness.streams.get(candidate.streamId)!.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.split",
    ]);
    expect(harness.streams.get(candidate.splitStreamId)!.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
    ]);
  });

  it("refuses a split without atomic appends and saves nothing", async () => {
    const harness = createHarness();
    const candidate = await separableCandidate(harness);
    (harness.eventStore as { appendToStreams?: unknown }).appendToStreams = undefined;

    await expect(split(harness, candidate, candidate.version)).rejects.toThrow("requires atomic multi-stream appends");
    expect(harness.streams.get(candidate.splitStreamId) ?? []).toHaveLength(0);
    expect(harness.streams.get(candidate.streamId)).toHaveLength(1);
  });

  it.each(["update", "split"] as const)(
    "refuses the %s as stale when the candidate is rejected after the read, and saves nothing",
    async (action) => {
      const harness = createHarness();
      const candidate = await separableCandidate(harness);
      const readStream = harness.eventStore.readStream.bind(harness.eventStore);
      vi.spyOn(harness.eventStore, "readStream").mockImplementationOnce(async (input) => {
        // Another reviewer rejects the candidate just after this command reads it.
        const read = await readStream(input);
        await ignore(harness, candidate.candidateId);
        return read;
      });

      const command =
        action === "update"
          ? harness.services.updateCatalogMergeCandidate({
              candidateId: candidate.candidateId,
              expectedVersion: candidate.version,
              edit: {},
              reason: "Correct the candidate",
              context,
            })
          : split(harness, candidate, candidate.version);

      await expect(command).rejects.toMatchObject({ code: "stale_merge_candidate" });
      expect(harness.streams.get(candidate.splitStreamId) ?? []).toHaveLength(0);
      expect(harness.streams.get(candidate.streamId)!.map((event) => event.eventType)).toEqual([
        "catalog.merge-candidate.created",
        "catalog.merge-candidate.ignored",
      ]);
    },
  );

  it("keeps a terminal candidate's own refusal when the update or split names its current version", async () => {
    const harness = createHarness();
    const candidate = await separableCandidate(harness);
    await ignore(harness, candidate.candidateId);
    const current = harness.streams.get(candidate.streamId)!.length;

    const refusals = await Promise.allSettled([
      harness.services.updateCatalogMergeCandidate({
        candidateId: candidate.candidateId,
        expectedVersion: current,
        edit: {},
        reason: "Correct the candidate",
        context,
      }),
      split(harness, candidate, current),
    ]);
    for (const refusal of refusals) {
      expect(refusal).toMatchObject({
        status: "rejected",
        reason: { message: "Terminal Catalog Merge Candidates cannot be changed." },
      });
      expect((refusal as PromiseRejectedResult).reason).not.toHaveProperty("code");
    }
    expect(harness.streams.get(candidate.streamId)).toHaveLength(current);
  });

  it("refuses a bulk review command at a version the candidate has moved on from with a concurrency conflict", async () => {
    const harness = createHarness();
    const candidate = await separableCandidate(harness);
    const { version } = await harness.runtime.loadCatalogMergeCandidateForReview(candidate.candidateId);
    await ignore(harness, candidate.candidateId);

    await expect(
      harness.runtime.applyCatalogMergeCandidateReviewAtVersion({
        candidateId: candidate.candidateId,
        command: {
          type: "PromoteCatalogMergeCandidate",
          reason: "Promote in bulk",
          actor: { userId: "usr_reviewer", accountId: null },
          promotedAt: "2026-06-24T12:30:00.000Z",
        },
        expectedVersion: version,
        context,
      }),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(harness.streams.get(candidate.streamId)!.at(-1)?.eventType).toBe("catalog.merge-candidate.ignored");

    await expect(
      harness.runtime.applyCatalogMergeCandidateReviewAtVersion({
        candidateId: candidate.candidateId,
        command: {
          type: "PromoteCatalogMergeCandidate",
          reason: "Promote in bulk",
          actor: { userId: "usr_reviewer", accountId: null },
          promotedAt: "2026-06-24T12:30:00.000Z",
        },
        expectedVersion: version + 1,
        context,
      }),
    ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
  });
});

describe("source observation merge candidate reconciliation regressions", () => {
  it.each([false, true])(
    "AC1/AC2 Time Spiral provider permutation reversed=%s matches the one-pass oracle at every step",
    async (reverse) => {
      const { mtgjson, scryfall } = await timeSpiralRows();
      const rows = reverse ? [scryfall, mtgjson] : [mtgjson, scryfall];
      const harness = createPersistenceHarness([], timeSpiralMappings());
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      const union: SourceObservationListRow[] = [];
      let candidateId: string | undefined;
      for (const row of rows) {
        union.push(row);
        harness.rows.push(row);
        const result = await runtime.persistCatalogMergeCandidatesFromObservations([row], context);
        expectOracle(result, union, timeSpiralMappings());
        expectPersistedOracle(harness, result);
        expect(result.candidates).toHaveLength(1);
        candidateId ??= result.candidates[0]!.candidateId;
        expect(result.candidates[0]!.candidateId).toBe(candidateId);
      }
      const state = harness.states()[0]!;
      expect(state.snapshot?.membership).toHaveLength(2);
      expect(state.snapshot?.conflicts).not.toHaveLength(0);
      expect([...harness.streams.values()][0]?.map((event) => event.eventType)).toEqual([
        "catalog.merge-candidate.created",
        "catalog.merge-candidate.refreshed",
      ]);
      expectNoDuplicateMembers(harness);
    },
  );

  it("AC3 Time Spiral cross-run re-import replaces only the incoming provider tuples and preserves both runs", async () => {
    const { mtgjson, scryfall } = await timeSpiralRows();
    const harness = createPersistenceHarness([mtgjson, scryfall], timeSpiralMappings());
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await runtime.persistCatalogMergeCandidatesFromObservations([mtgjson], context);
    expectOracle(
      await runtime.persistCatalogMergeCandidatesFromObservations([scryfall], context),
      [mtgjson, scryfall],
      timeSpiralMappings(),
    );
    const refreshed = { ...mtgjson, source_record_hash: "changed-mtgjson-hash", sync_run_id: "job_time_spiral_run_2" };
    harness.rows.splice(0, harness.rows.length, refreshed, scryfall);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([refreshed], context);
    expectOracle(result, [refreshed, scryfall], timeSpiralMappings());
    expectPersistedOracle(harness, result);
    expect(result.candidates[0]?.snapshot.syncRunIds).toEqual(["job_time_spiral_run_1", "job_time_spiral_run_2"]);
    expect(
      result.candidates[0]?.snapshot.membership.find((member) => member.providerKey === "scryfall")?.sourceRecordHash,
    ).toBe(scryfall.source_record_hash);
  });

  it("makes a candidate blocked by the set's release date ready when its set is imported again", async () => {
    const rows = await timeSpiralRows();
    const dated = (row: SourceObservationListRow, releaseDate: string) =>
      ({ ...row, normalized: { ...row.normalized, rarity: "Rare", releaseDate } }) as SourceObservationListRow;
    const mtgjson = dated(rows.mtgjson, "2025-06-13");
    const scryfall = dated(rows.scryfall, "2025-12-05");
    const [current] = buildCatalogMergeCandidatesFromObservations([mtgjson, scryfall], {
      addedAt: mtgjson.observed_at,
      acceptedScopeMappings: timeSpiralMappings(),
      providerUnitKeyByObservationId: Object.fromEntries(
        [mtgjson, scryfall].map((row) => [row.observation_id, `${row.provider_key}:mtg:single-card:reference-data`]),
      ),
    }).candidates;
    // The snapshot an earlier release stored, when any two different dates were a conflict.
    const blocked: CatalogMergeCandidateReviewSnapshot = {
      ...current!.snapshot,
      proposedCatalogItemFacts: { ...current!.snapshot.proposedCatalogItemFacts, releaseDate: "2025-06-13" },
      conflicts: [
        {
          code: "releaseDate-mismatch",
          severity: "blocking",
          message: "Observations disagree on releaseDate.",
          fieldPath: "catalogItem.releaseDate",
          observationIds: [mtgjson.observation_id, scryfall.observation_id],
          existingValue: ["2025-12-05"],
          proposedValue: "2025-06-13",
        },
      ],
    };
    const harness = createPersistenceHarness([mtgjson, scryfall], timeSpiralMappings());
    await harness.deps.eventStore.appendToStream({
      streamId: catalogMergeCandidateStreamId(current!.candidateId),
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "catalog.merge-candidate.created",
          payload: {
            candidateId: current!.candidateId,
            status: "has-conflicts",
            snapshot: blocked,
            createdAt: mtgjson.observed_at,
          },
        },
      ],
    });
    harness.project();
    expect(harness.states()[0]?.status).toBe("has-conflicts");
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });

    await runtime.persistCatalogMergeCandidatesFromObservations([mtgjson], context, {
      preserveTerminalProviderReplays: true,
    });

    expect(harness.states()).toHaveLength(1);
    expect(harness.states()[0]).toMatchObject({
      status: "ready",
      snapshot: { conflicts: [], proposedCatalogItemFacts: { releaseDate: "2025-12-05" } },
    });
    const stored = [...harness.streams.values()][0]!.length;
    await runtime.persistCatalogMergeCandidatesFromObservations([scryfall], context, {
      preserveTerminalProviderReplays: true,
    });
    expect([...harness.streams.values()][0]).toHaveLength(stored);
  });
  it.each(["rejected", "excluded", "elsewhere"] as const)(
    "AC4b current member %s leaves exactly as one-pass matching",
    async (mode) => {
      const first = observationRow("obs_a", "a");
      const second = observationRow("obs_b", "b");
      const retained = observationRow("obs_c", "c");
      const harness = createPersistenceHarness([first, second, retained]);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      await runtime.persistCatalogMergeCandidatesFromObservations([first, retained], context);
      const changed =
        mode === "rejected"
          ? { ...first, status: "rejected" }
          : {
              ...first,
              normalized: normalizedObservation({
                ...pokemonFacts(first),
                ...(mode === "excluded" ? { setId: "unmapped", setName: "Unmapped" } : { cardNumber: "99" }),
              }),
            };
      harness.rows.splice(0, harness.rows.length, changed, second, retained);
      const result = await runtime.persistCatalogMergeCandidatesFromObservations([second], context);
      expectOracle(result, mode === "rejected" ? [second, retained] : [changed, second, retained], [
        acceptedScopeMapping(),
      ]);
      expectNoDuplicateMembers(harness);
      expectPersistedOracle(harness, result);
    },
  );

  it.each([false, true])(
    "AC4c cross-fingerprint reference join reversed=%s never leaves duplicate holders",
    async (reverse) => {
      const references = [{ providerKey: "synthetic", externalKey: "synthetic-shared-card" }];
      const a = {
        ...observationRow("obs_z_unit_a", "a"),
        normalized: normalizedObservation({
          ...pokemonFacts(observationRow("unused", "unused")),
          cardNumber: "54",
          externalCatalogItemReferences: references,
        }),
      };
      const b = {
        ...observationRow("obs_a_unit_b", "b"),
        normalized: normalizedObservation({
          ...a.normalized,
          cardNumber: "",
          externalCatalogItemReferences: references,
        }),
      };
      const harness = createPersistenceHarness([a, b]);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      const [first, second] = reverse ? [b, a] : [a, b];
      await runtime.persistCatalogMergeCandidatesFromObservations([first!], context);
      harness.project();
      const before = [...harness.streams.values()].reduce((count, events) => count + events.length, 0);
      if (reverse) {
        expectOracle(
          await runtime.persistCatalogMergeCandidatesFromObservations([second!], context),
          [a, b],
          [acceptedScopeMapping()],
        );
      } else {
        // b sorts ahead of a and re-keys the group; a's unreviewed candidate is refreshed in place.
        const [predecessorId] = [...harness.streams.keys()];
        const result = await runtime.persistCatalogMergeCandidatesFromObservations([second!], context);
        expect(catalogMergeCandidateStreamId(result.candidates[0]!.candidateId)).toBe(predecessorId);
        expect(withoutTimestamps(result.candidates.map((candidate) => candidate.snapshot))).toEqual(
          withoutTimestamps(oracleCandidates([a, b]).map((candidate) => candidate.snapshot)),
        );
        expect([...harness.streams.values()].reduce((count, events) => count + events.length, 0)).toBe(before + 1);
        expectPersistedOracle(harness, result);
      }
      expectNoDuplicateMembers(harness);
    },
  );

  it("takes a shared id off the first card's candidate once a second card arrives with it", async () => {
    const references = [{ providerKey: "tcgplayer", externalKey: "product:88131" }];
    const [first, second] = ["28", "29"].map((cardNumber) => ({
      ...observationRow(`obs_card_${cardNumber}`, cardNumber),
      normalized: normalizedObservation({
        ...pokemonFacts(observationRow("unused", "unused")),
        cardNumber,
        externalCatalogItemReferences: references,
      }),
    }));
    const harness = createPersistenceHarness([first!, second!]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const alone = await runtime.persistCatalogMergeCandidatesFromObservations([first!], context);
    expect(alone.candidates[0]?.snapshot.proposedExternalCatalogItemReferences).toEqual(references);
    harness.project();

    await runtime.persistCatalogMergeCandidatesFromObservations([second!], context);

    const states = harness.states();
    expect(states.map((state) => state.status)).toEqual(["ready", "ready"]);
    expect(states.map((state) => state.snapshot?.proposedExternalCatalogItemReferences)).toEqual([[], []]);
    expectNoDuplicateMembers(harness);
  });

  it.each([false, true])(
    "AC4d concurrent refresh is version-guarded with projection discovered=%s",
    async (project) => {
      const a = observationRow("obs_a", "a");
      const b = observationRow("obs_b", "b");
      const concurrent = observationRow("obs_c", "c");
      const harness = createPersistenceHarness([a, b, concurrent]);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      const created = await runtime.persistCatalogMergeCandidatesFromObservations([a], context);
      if (project) harness.project();
      const writer = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      const append = harness.deps.eventStore.appendToStream.bind(harness.deps.eventStore);
      let raced = false;
      vi.spyOn(harness.deps.eventStore, "appendToStream").mockImplementation(async (input) => {
        if (!raced) {
          raced = true;
          const snapshot = buildCatalogMergeCandidatesFromObservations([a, concurrent], {
            addedAt: a.observed_at,
            acceptedScopeMappings: [acceptedScopeMapping()],
            providerUnitKeyByObservationId: pokemonUnitKeys([a, concurrent]),
          }).candidates[0]!.snapshot;
          await append({
            streamId: catalogMergeCandidateStreamId(created.candidates[0]!.candidateId),
            expectedVersion: 1,
            context,
            events: [
              {
                eventType: "catalog.merge-candidate.refreshed",
                payload: {
                  candidateId: created.candidates[0]!.candidateId,
                  status: "ready",
                  snapshot,
                  refreshedAt: a.observed_at,
                },
              },
            ],
          });
        }
        return append(input);
      });
      await expect(writer.persistCatalogMergeCandidatesFromObservations([b], context)).rejects.toMatchObject({
        code: "concurrency_conflict",
      });
      expect(harness.states()[0]?.snapshot?.membership.map((member) => member.observationId)).toEqual([
        a.observation_id,
        concurrent.observation_id,
      ]);
      expect([...harness.streams.values()][0]).toHaveLength(2);
    },
  );

  it("AC4d guards creates with no_stream when another worker creates after reconciliation", async () => {
    const a = observationRow("obs_a", "a");
    const b = observationRow("obs_b", "b");
    const harness = createPersistenceHarness([a, b]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const append = harness.deps.eventStore.appendToStream.bind(harness.deps.eventStore);
    let raced = false;
    vi.spyOn(harness.deps.eventStore, "appendToStream").mockImplementation(async (input) => {
      if (!raced) {
        raced = true;
        expect(input.expectedVersion).toBe("no_stream");
        await append({
          ...input,
          events: [
            {
              ...input.events[0]!,
              payload: {
                ...input.events[0]!.payload,
                snapshot: buildCatalogMergeCandidatesFromObservations([a], {
                  addedAt: a.observed_at,
                  acceptedScopeMappings: [acceptedScopeMapping()],
                  providerUnitKeyByObservationId: pokemonUnitKeys([a]),
                }).candidates[0]!.snapshot,
              },
            },
          ],
        });
      }
      return append(input);
    });
    await expect(runtime.persistCatalogMergeCandidatesFromObservations([b], context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    expect(harness.states()[0]?.snapshot?.membership.map((member) => member.observationId)).toEqual([a.observation_id]);
  });

  it("AC4e reads more than a page of prior members completely in a single by-ID query", async () => {
    const prior = Array.from({ length: 1001 }, (_, index) =>
      observationRow(`obs_${String(index).padStart(4, "0")}`, `key_${index}`),
    );
    const incoming = observationRow("obs_z_incoming", "incoming");
    const harness = createPersistenceHarness([...prior, incoming]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await runtime.persistCatalogMergeCandidatesFromObservations(prior, context);
    const query = vi.spyOn(harness.deps.db, "query");
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([incoming], context);
    expectOracle(result, [...prior, incoming], [acceptedScopeMapping()]);
    const reads = query.mock.calls.filter(([sql]) => sql.includes("FROM catalog_source_observations"));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.[0]).not.toMatch(/LIMIT/i);
    expect(reads[0]?.[1]?.[0]).toHaveLength(prior.length);
  });

  it("F4 loads zero streams from another scope even after this runtime touched that scope", async () => {
    const a = observationRow("obs_scope_a", "a");
    const b = {
      ...observationRow("obs_scope_b", "b"),
      normalized: normalizedObservation({ ...pokemonFacts(a), setId: "other", setName: "Other" }),
    };
    const mappings = [
      acceptedScopeMapping(),
      {
        ...acceptedScopeMapping(),
        mapping_id: "map_other",
        scope_record_id: "scope_other",
        set_id: "other",
        set_name: "Other",
      },
    ];
    const harness = createPersistenceHarness([a, b], mappings);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const first = await runtime.persistCatalogMergeCandidatesFromObservations([a], context);
    const read = vi.spyOn(harness.deps.eventStore, "readStream");
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([b], context);
    expectOracle(result, [b], mappings);
    expect(
      read.mock.calls.filter(
        ([request]) => request.streamId === catalogMergeCandidateStreamId(first.candidates[0]!.candidateId),
      ),
    ).toEqual([]);
  });

  it("F4 keeps both providers after a fresh runtime starts with projection discovery empty", async () => {
    const { mtgjson: first, scryfall: second } = await timeSpiralRows();
    const harness = createPersistenceHarness([first, second], timeSpiralMappings());

    const firstRuntime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const firstResult = await firstRuntime.persistCatalogMergeCandidatesFromObservations([first], context);
    const secondRuntime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const secondResult = await secondRuntime.persistCatalogMergeCandidatesFromObservations([second], context);

    expect(firstResult.candidates).toHaveLength(1);
    expectOracle(firstResult, [first], timeSpiralMappings());
    expectOracle(secondResult, [first, second], timeSpiralMappings());
    expect(secondResult.candidates[0]?.snapshot.membership.map((member) => member.observationId)).toEqual([
      first.observation_id,
      second.observation_id,
    ]);
    expectPersistedOracle(harness, secondResult);
  });

  it("F4 loads newly generated candidate IDs and reconciles their undiscovered members until stable", async () => {
    const a = observationRow("obs_a", "a");
    const b = observationRow("obs_b", "b");
    const c = {
      ...observationRow("obs_c", "c"),
      normalized: normalizedObservation({ ...pokemonFacts(a), cardNumber: "99" }),
    };
    const harness = createPersistenceHarness([a, b, c]);
    const firstRuntime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await firstRuntime.persistCatalogMergeCandidatesFromObservations([a, b], context);
    harness.project();
    await firstRuntime.persistCatalogMergeCandidatesFromObservations([c], context);
    const changed = { ...b, normalized: normalizedObservation({ ...pokemonFacts(b), cardNumber: "99" }) };
    harness.rows.splice(0, harness.rows.length, a, changed, c);
    const secondRuntime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const result = await secondRuntime.persistCatalogMergeCandidatesFromObservations([a], context);
    expectOracle(result, [a, changed, c], [acceptedScopeMapping()]);
    expectNoDuplicateMembers(harness);
  });

  it("AC4b removes an existing member whose row is no longer eligible for matching", async () => {
    const first = observationRow("obs_tcgdex_054", "sv2-054");
    const second = observationRow("obs_tcgdex_054_refresh", "sv2-054-refresh");
    const harness = createPersistenceHarness([first]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });

    await runtime.persistCatalogMergeCandidatesFromObservations([first], context);
    harness.rows.splice(0, harness.rows.length, { ...first, status: "rejected" }, second);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([second], context);

    expectOracle(result, [second], [acceptedScopeMapping()]);
    expectPersistedOracle(harness, result);
    expect(result.candidates[0]?.snapshot.membership.map((member) => member.observationId)).toEqual([
      second.observation_id,
    ]);
  });

  it.each([false, true])(
    "AC4a fails closed when an existing member row is absent; substituted=%s",
    async (substituted) => {
      const first = observationRow("obs_tcgdex_054", "sv2-054");
      const second = observationRow("obs_tcgdex_054_refresh", "sv2-054-refresh");
      const harness = createPersistenceHarness([first]);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });

      await runtime.persistCatalogMergeCandidatesFromObservations([first], context);
      harness.rows.splice(0, harness.rows.length, second);
      if (substituted) {
        const query = harness.deps.db.query.bind(harness.deps.db);
        vi.spyOn(harness.deps.db, "query").mockImplementation(async (sql, values) =>
          sql.includes("WHERE observation_id = ANY") ? { rows: [second], rowCount: 1 } : query(sql, values),
        );
      }

      await expect(runtime.persistCatalogMergeCandidatesFromObservations([second], context)).rejects.toThrow(
        "could not prove every existing member row",
      );
      expect([...harness.streams.values()][0]).toHaveLength(1);
    },
  );

  it("AC3 retains the other member when one unit is re-imported", async () => {
    const first = observationRow("obs_tcgdex_054", "sv2-054");
    const second = observationRow("obs_tcgdex_054_refresh", "sv2-054-refresh");
    const refreshed = { ...first, source_record_hash: "obs_tcgdex_054-new-hash", sync_run_id: "job_sync_2" };
    const harness = createPersistenceHarness([first, second]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });

    await runtime.persistCatalogMergeCandidatesFromObservations([first], context);
    harness.rows.splice(0, harness.rows.length, first, second);
    const both = await runtime.persistCatalogMergeCandidatesFromObservations([second], context);
    harness.rows.splice(0, harness.rows.length, refreshed, second);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([refreshed], context);

    expectOracle(result, [refreshed, second], [acceptedScopeMapping()]);
    expectPersistedOracle(harness, result);
    expect(both.candidates[0]?.snapshot.membership).toHaveLength(2);
    expect(result.candidates[0]?.snapshot.membership.map((member) => member.observationId)).toEqual([
      first.observation_id,
      second.observation_id,
    ]);
    expect(
      result.candidates[0]?.snapshot.membership.find((member) => member.observationId === first.observation_id),
    ).toMatchObject({ sourceRecordHash: refreshed.source_record_hash });
  });
});

describe("source observation merge candidate repeat-import re-keying (#12660)", () => {
  const primary = observationRow("tcgdex_ja_sv9_001", "sv9-001");
  const reKeyed = {
    ...primary,
    sync_run_id: "job_sync_2",
    source_record_hash: "tcgdex_ja_sv9_001-holofoil-hash",
    normalized: normalizedObservation({
      ...pokemonFacts(primary),
      cardVariantKey: "holofoil",
      cardVariantLabel: "Holofoil",
      cardVariantSourceKey: "holo",
    }),
  };

  it("refreshes an unreviewed candidate in place when newer provider facts re-key its member", async () => {
    const harness = createPersistenceHarness([primary]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([primary], context);
    const predecessorId = created.candidates[0]!.candidateId;
    harness.project();
    expect(oracleCandidates([reKeyed])[0]!.candidateId).not.toBe(predecessorId);

    harness.rows.splice(0, harness.rows.length, reKeyed);
    const repeated = await runtime.persistCatalogMergeCandidatesFromObservations([reKeyed], context);
    const again = await runtime.persistCatalogMergeCandidatesFromObservations([reKeyed], context);

    for (const result of [repeated, again]) {
      expect(result.candidates.map((candidate) => candidate.candidateId)).toEqual([predecessorId]);
      expect(result.candidates[0]!.snapshot).toMatchObject({
        identity: { variantKey: "holofoil" },
        syncRunIds: ["job_sync_2"],
        membership: [{ observationId: primary.observation_id, sourceRecordHash: reKeyed.source_record_hash }],
      });
    }
    expect([...harness.streams.keys()]).toEqual([catalogMergeCandidateStreamId(predecessorId)]);
    expect(harness.states()[0]).toMatchObject({ status: "ready", statusReason: null });
    expectPersistedOracle(harness, again);
    expectNoDuplicateMembers(harness);
  });

  it("keeps failing closed when the re-keyed predecessor carries a review decision", async () => {
    const harness = createPersistenceHarness([primary]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([primary], context);
    const streamId = catalogMergeCandidateStreamId(created.candidates[0]!.candidateId);
    const deferred = decideCatalogMergeCandidate(harness.states()[0]!, {
      type: "DeferCatalogMergeCandidate",
      reason: "Waiting for the printed rarity.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      deferredAt: "2026-12-16T00:00:00.000Z",
    });
    await harness.deps.eventStore.appendToStream({
      streamId,
      expectedVersion: 1,
      context,
      events: deferred.map((event) => ({ eventType: event.type, payload: event.data })),
    });
    harness.project();

    harness.rows.splice(0, harness.rows.length, reKeyed);
    await expect(runtime.persistCatalogMergeCandidatesFromObservations([reKeyed], context)).rejects.toThrow(
      "stale after re-keying",
    );
    expect([...harness.streams.keys()]).toEqual([streamId]);
    expect(harness.states()[0]).toMatchObject({ status: "deferred" });
  });

  it("refuses before any write when a new identity's key is a stream that continues a re-keyed identity", async () => {
    const harness = createPersistenceHarness([primary]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([primary], context);
    const predecessorId = created.candidates[0]!.candidateId;
    const streamId = catalogMergeCandidateStreamId(predecessorId);
    harness.project();
    harness.rows.splice(0, harness.rows.length, reKeyed);
    await runtime.persistCatalogMergeCandidatesFromObservations([reKeyed], context);
    await appendCandidateDecision(harness, streamId, {
      type: "DeferCatalogMergeCandidate",
      reason: "Waiting for the printed rarity.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      deferredAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    const other = {
      ...observationRow("other", "sv9-other"),
      normalized: { ...pokemonFacts(primary), externalCatalogItemReferences: [] },
    };
    expect(oracleCandidates([other])[0]!.candidateId).toBe(predecessorId);
    const before = streamSnapshot(harness);

    harness.rows.splice(0, harness.rows.length, reKeyed, other);
    const refusal = await runtime
      .persistCatalogMergeCandidatesFromObservations([reKeyed, other], context)
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
    expect(refusal).toMatchObject({ code: "rekeyed-identity-collision", candidateId: predecessorId });
    expect(streamSnapshot(harness)).toEqual(before);
    expect(harness.states()[0]).toMatchObject({ status: "deferred" });
  });

  it.each([
    ["re-keyed in place", true],
    ["never re-keyed", false],
  ])("preserves a promoted candidate %s on an identical provider replay", async (_label, rekey) => {
    const harness = createPersistenceHarness([primary]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, primary);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([primary], context);
    const candidateId = created.candidates[0]!.candidateId;
    const streamId = catalogMergeCandidateStreamId(candidateId);
    harness.project();
    const replayed = rekey ? reKeyed : primary;
    if (rekey) {
      await recordSourceObservation(harness, reKeyed);
      harness.rows.splice(0, harness.rows.length, reKeyed);
      await runtime.persistCatalogMergeCandidatesFromObservations([reKeyed], context);
      harness.project();
    }
    await appendCandidateDecision(harness, streamId, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed provider facts.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    const promotedHistory = [...harness.streams.get(streamId)!];

    const result = await runtime.persistCatalogMergeCandidatesFromObservations([replayed], context, {
      preserveTerminalProviderReplays: true,
    });

    expect(result.candidates.map((candidate) => candidate.candidateId)).toEqual([candidateId]);
    expect(result.reviewedEvidenceChangedCandidateIds).toEqual([]);
    expect(harness.streams.get(streamId)).toEqual(promotedHistory);
    expect(candidateStreamIds(harness)).toEqual([streamId]);

    // Newer facts for the same member keep the reviewed decision and are reported for reapply (#12756).
    const changed = { ...replayed, normalized: { ...pokemonFacts(replayed), name: "Charizard ex (reprint)" } };
    harness.rows.splice(0, harness.rows.length, changed);
    const kept = await runtime.persistCatalogMergeCandidatesFromObservations([changed], context, {
      preserveTerminalProviderReplays: true,
    });
    expect(kept.reviewedEvidenceChangedCandidateIds).toEqual([candidateId]);
    expect(kept.candidates.map((candidate) => candidate.snapshot)).toEqual([harness.states()[0]!.snapshot]);
    expect(harness.streams.get(streamId)).toEqual(promotedHistory);

    // Outside a provider import the terminal guard still refuses.
    await expect(runtime.persistCatalogMergeCandidatesFromObservations([changed], context)).rejects.toThrow(
      "Terminal Catalog Merge Candidates cannot be changed.",
    );
    expect(harness.streams.get(streamId)).toEqual(promotedHistory);
  });

  it("refreshes the rest of a scope when a promoted candidate's provider evidence changed (#12756)", async () => {
    const sibling = {
      ...observationRow("tcgdex_ja_sv9_002", "sv9-002"),
      normalized: normalizedObservation({ ...pokemonFacts(primary), cardNumber: "55" }),
    };
    const harness = createPersistenceHarness([primary, sibling]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, primary);
    await recordSourceObservation(harness, sibling);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([primary, sibling], context);
    expect(created.candidates).toHaveLength(2);
    harness.project();
    const promotedId = oracleCandidates([primary])[0]!.candidateId;
    const siblingId = oracleCandidates([sibling])[0]!.candidateId;
    const promotedStream = catalogMergeCandidateStreamId(promotedId);
    const siblingStream = catalogMergeCandidateStreamId(siblingId);
    await appendCandidateDecision(harness, promotedStream, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed provider facts.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    const promotedHistory = [...harness.streams.get(promotedStream)!];
    const siblingVersion = harness.streams.get(siblingStream)!.length;

    // A corrected provider profile changes both cards' evidence in one scope import.
    const corrected = [primary, sibling].map((row) => ({
      ...row,
      sync_run_id: "job_sync_2",
      source_record_hash: `${row.observation_id}-corrected-hash`,
      source_mapping_fingerprint: "corrected-mapping",
      normalized: { ...pokemonFacts(row), name: "Charizard ex (corrected)" },
    }));
    harness.rows.splice(0, harness.rows.length, ...corrected);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations(corrected, context, {
      preserveTerminalProviderReplays: true,
    });

    expect(result.reviewedEvidenceChangedCandidateIds).toEqual([promotedId]);
    expect(harness.streams.get(promotedStream)).toEqual(promotedHistory);
    const siblingHistory = harness.streams.get(siblingStream)!;
    expect(siblingHistory).toHaveLength(siblingVersion + 1);
    expect(siblingHistory.at(-1)).toMatchObject({ eventType: "catalog.merge-candidate.refreshed" });
    harness.project();
    expect(harness.states().find((state) => state.id === siblingId)!.snapshot!.proposedCatalogItemFacts).toMatchObject({
      name: "Charizard ex (corrected)",
    });
    expect(candidateStreamIds(harness)).toEqual([promotedStream, siblingStream].sort());
  });

  describe("a reviewed card whose provider now states another finish", () => {
    const sibling = {
      ...observationRow("tcgdex_ja_sv9_002", "sv9-002"),
      normalized: normalizedObservation({ ...pokemonFacts(primary), cardNumber: "55" }),
    };
    const promote = {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed provider facts.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    } as const;
    const defer = {
      type: "DeferCatalogMergeCandidate",
      reason: "Waiting for the printed rarity.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      deferredAt: "2026-12-16T00:00:00.000Z",
    } as const;

    async function arrangeReviewed(decision: typeof promote | typeof defer, card = primary) {
      const harness = createPersistenceHarness([card, sibling]);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      await recordSourceObservation(harness, card);
      await recordSourceObservation(harness, sibling);
      await runtime.persistCatalogMergeCandidatesFromObservations([card, sibling], context);
      harness.project();
      const reviewedId = oracleCandidates([card])[0]!.candidateId;
      const siblingId = oracleCandidates([sibling])[0]!.candidateId;
      const reviewedStream = catalogMergeCandidateStreamId(reviewedId);
      await appendCandidateDecision(harness, reviewedStream, decision);
      harness.project();
      const history = [...harness.streams.get(reviewedStream)!];
      async function reimport(
        rows: readonly (typeof primary)[],
        onReviewedCatalogItemReferenceRefresh?: (refresh: { expectedVersion?: number }) => Promise<void>,
      ) {
        for (const row of rows) await recordSourceObservation(harness, row);
        harness.rows.splice(0, harness.rows.length, ...rows);
        const result = await runtime.persistCatalogMergeCandidatesFromObservations(rows, context, {
          preserveTerminalProviderReplays: true,
          ...(onReviewedCatalogItemReferenceRefresh ? { onReviewedCatalogItemReferenceRefresh } : {}),
        });
        harness.project();
        return result;
      }
      return { harness, reviewedId, siblingId, reviewedStream, history, reimport };
    }
    const renamedSibling = {
      ...sibling,
      sync_run_id: "job_sync_2",
      source_record_hash: "sibling-hash-2",
      normalized: { ...pokemonFacts(sibling), name: "Charizard ex (corrected)" },
    };

    it.each([
      ["promoted", promote],
      ["deferred", defer],
    ] as const)("is reported and keeps its %s decision while the rest of the set goes on", async (status, decision) => {
      const { harness, reviewedId, siblingId, reviewedStream, history, reimport } = await arrangeReviewed(decision);

      for (let turn = 0; turn < 2; turn += 1) {
        const result = await reimport([reKeyed, renamedSibling]);
        expect(result.reviewedEvidenceChangedCandidateIds).toEqual([reviewedId]);
        expect(result.exclusions).toEqual([]);
      }

      expect(harness.streams.get(reviewedStream)).toEqual(history);
      expect(harness.states().find((state) => state.id === reviewedId)).toMatchObject({ status });
      expect(
        harness.states().find((state) => state.id === siblingId)!.snapshot!.proposedCatalogItemFacts,
      ).toMatchObject({ name: "Charizard ex (corrected)" });
      expect(candidateStreamIds(harness)).toHaveLength(2);
      expectNoDuplicateMembers(harness);
    });

    describe("and names a marketplace product", () => {
      const product = { providerKey: "tcgplayer", externalKey: "product:foil-only" };
      const itemId = "cat_synthetic_finish";
      const withProducts = (row: typeof primary, ...references: (typeof product)[]) => ({
        ...row,
        source_record_hash: `${row.source_record_hash}-${references.length}`,
        normalized: { ...pokemonFacts(row), externalCatalogItemReferences: references },
      });
      async function arrangeOnItem(...approved: (typeof product)[]) {
        const arranged = await arrangeReviewed(promote, withProducts(primary, ...approved));
        const { harness, reviewedId, reviewedStream } = arranged;
        const { snapshot } = harness.states().find((state) => state.id === reviewedId)!;
        const planFingerprint = `sha256:${"a".repeat(64)}`;
        const work = { approvalVersion: 1, jobId: "job_synthetic", unitId: "unit_synthetic", catalogItemId: itemId };
        await appendCandidateDecision(harness, reviewedStream, {
          type: "PlanCatalogMergeCandidatePromotion",
          plan: {
            ...work,
            mode: "create",
            targetBaseline: { streamVersion: 0, status: null },
            identityFingerprint: snapshot!.identityFingerprint,
            membership: snapshot!.membership,
            profiles: [
              {
                providerKey: primary.provider_key,
                profileKey: primary.source_profile_key,
                profileVersion: primary.source_profile_version,
              },
            ],
            catalogMapping: { fields: [{ fieldPath: "catalogItem.cardVariant", fieldId: "card-variant" }] },
            referenceRecordIds: {},
            assetPlan: null,
            commands: [{ type: "CreateCatalogItem" }],
            planFingerprint,
          } as never,
          plannedAt: "2026-12-16T00:00:01.000Z",
        });
        await appendCandidateDecision(harness, reviewedStream, {
          type: "RecordCatalogMergeCandidatePromotionApplied",
          application: { ...work, appliedMode: "create", planFingerprint },
          appliedAt: "2026-12-16T00:00:02.000Z",
        });
        harness.project();
        let version = 0;
        async function record(name: string, payload: JsonObject, metadata: JsonObject = {}) {
          await harness.deps.eventStore.appendToStream({
            streamId: `catalog.item-${itemId}`,
            expectedVersion: version,
            context,
            events: [{ eventType: `catalog.catalog-item.${name}`, payload, metadata }],
          });
          version += 1;
        }
        const setFinish = (value: string, metadata?: JsonObject) =>
          record("field-value-set", { fieldId: "card-variant", value }, metadata);
        const ours = { correctedByCandidateId: reviewedId };
        await setFinish(pokemonFacts(primary).cardVariantLabel);
        const linkedBy = async (row: typeof primary) =>
          (await arranged.reimport([row, renamedSibling])).reviewedCatalogItemReferenceRefreshes;
        return { ...arranged, record, ours, setFinish, linkedBy };
      }
      const linked = (candidateId: string) => [{ candidateId, catalogItemId: itemId, references: [product] }];

      it("links it only once the Catalog Item has that finish", async () => {
        const { reviewedId, setFinish, linkedBy } = await arrangeOnItem();
        const foilOnly = withProducts(reKeyed, product);
        expect(await linkedBy(foilOnly)).toEqual([]);
        await setFinish("Holofoil");
        expect(await linkedBy(foilOnly)).toEqual(linked(reviewedId));
      });

      it("does not link it to an Item whose finish an operator chose", async () => {
        const { setFinish, linkedBy } = await arrangeOnItem();
        await setFinish("Cosmos Foil");
        expect(await linkedBy(withProducts(reKeyed, product))).toEqual([]);
      });

      it("does not link the approved finish's product while the Item is corrected to another", async () => {
        const { reviewedId, setFinish, linkedBy } = await arrangeOnItem();
        await setFinish("Holofoil");
        const standard = withProducts({ ...primary, sync_run_id: "job_sync_2" }, product);
        expect(await linkedBy(standard)).toEqual([]);
        await setFinish(pokemonFacts(primary).cardVariantLabel);
        expect(await linkedBy(standard)).toEqual(linked(reviewedId));
      });

      it.each([
        ["the approved product", product],
        ["another product", { ...product, externalKey: "product:replacement" }],
      ])("links %s once the Item is back in the approved finish", async (_case, named) => {
        const { reviewedId, record, ours, setFinish, linkedBy } = await arrangeOnItem(product);
        await setFinish("Holofoil", ours);
        await setFinish(pokemonFacts(primary).cardVariantLabel, ours);
        await record("external-catalog-item-reference-unlinked", product, ours);
        const back = withProducts({ ...primary, sync_run_id: "job_sync_3" }, named);
        expect(await linkedBy(back)).toEqual([{ candidateId: reviewedId, catalogItemId: itemId, references: [named] }]);
        await record("external-catalog-item-reference-linked", named);
        expect(await linkedBy(back)).toEqual([]);
        await record("external-catalog-item-reference-unlinked", named);
        expect(await linkedBy(back)).toEqual([]);
      });

      it("does not give back a product that two cards now name", async () => {
        const { record, ours, setFinish, reimport } = await arrangeOnItem(product);
        await setFinish("Holofoil", ours);
        await setFinish(pokemonFacts(primary).cardVariantLabel, ours);
        await record("external-catalog-item-reference-unlinked", product, ours);
        const back = withProducts({ ...primary, sync_run_id: "job_sync_3" }, product);
        const result = await reimport([back, withProducts(renamedSibling, product)]);
        expect(result.reviewedCatalogItemReferenceRefreshes).toEqual([]);
      });

      it("reads the finish again before it links, and once more when the Item changes in between", async () => {
        const { harness, record, setFinish, reimport } = await arrangeOnItem();
        await setFinish("Holofoil");
        const versions: (number | undefined)[] = [];
        const link = vi.fn(async ({ expectedVersion }: { expectedVersion?: number }) => {
          versions.push(expectedVersion);
          // First another change of the Item, then an operator's own finish, each just before the write.
          await (versions.length === 1
            ? record("field-value-set", { fieldId: "rarity", value: "Rare" })
            : setFinish("Cosmos"));
          await harness.deps.eventStore.appendToStream({
            streamId: `catalog.item-${itemId}`,
            expectedVersion: expectedVersion!,
            context,
            events: [{ eventType: "catalog.catalog-item.external-catalog-item-reference-linked", payload: product }],
          });
        });
        await reimport([withProducts(reKeyed, product), renamedSibling], link);
        expect(versions).toEqual([2, 3]);
        expect(harness.streams.get(`catalog.item-${itemId}`)).toHaveLength(4);
      });
    });

    it("leaves out a new record of the finish the reviewed card holds, and says so", async () => {
      const { harness, reviewedId, reviewedStream, history, reimport } = await arrangeReviewed(promote);
      const reprint = {
        ...observationRow("tcgdex_ja_sv9_001_again", "sv9-001:again"),
        normalized: { ...pokemonFacts(primary), externalCatalogItemReferences: [] },
      };
      const result = await reimport([reKeyed, renamedSibling, reprint]);

      expect(result.reviewedEvidenceChangedCandidateIds).toEqual([reviewedId]);
      expect(result.reviewedCatalogItemReferenceRefreshes).toEqual([]);
      expect(result.exclusions).toEqual([
        expect.objectContaining({ observationId: reprint.observation_id, code: "finish-held-by-review" }),
      ]);
      expect(harness.streams.get(reviewedStream)).toEqual(history);
      expect(candidateStreamIds(harness)).toHaveLength(2);
    });
  });

  it("refuses a provider replay that drops a reviewed member from the same provider (#12756)", async () => {
    const second = observationRow("tcgdex_ja_sv9_001_alt", "sv9-001-alt");
    const harness = createPersistenceHarness([primary, second]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, primary);
    await recordSourceObservation(harness, second);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([primary, second], context);
    expect(created.candidates).toHaveLength(1);
    expect(created.candidates[0]!.snapshot.membership).toHaveLength(2);
    const streamId = catalogMergeCandidateStreamId(created.candidates[0]!.candidateId);
    harness.project();
    await appendCandidateDecision(harness, streamId, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed provider facts.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    const promotedHistory = [...harness.streams.get(streamId)!];

    // The same provider no longer places the second member in this candidate.
    harness.rows.splice(0, harness.rows.length, primary);
    await expect(
      runtime.persistCatalogMergeCandidatesFromObservations([primary], context, {
        preserveTerminalProviderReplays: true,
      }),
    ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
    expect(harness.streams.get(streamId)).toEqual(promotedHistory);
  });
});

describe("source observation merge candidate supersession after a per-print re-key (#12660)", () => {
  const cards = ["Card One", "Card Two", "Card Three"].map((name, index) => ({
    ...observationRow(`obs_glorious_${index + 1}`, `card:glorious-${index + 1}`),
    normalized: normalizedObservation({ ...pokemonFacts(observationRow("seed", "seed")), name, cardNumber: "" }),
  }));
  const perPrint = cards.map((row, index) => ({
    ...row,
    sync_run_id: "job_sync_2",
    normalized: { ...pokemonFacts(row), cardNumber: String(index + 1) },
  }));

  it("supersedes an unreviewed whole-set candidate split into one candidate per print, and replays as a no-op", async () => {
    const harness = createPersistenceHarness(cards);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
    expect(created.candidates).toHaveLength(1);
    const predecessorId = created.candidates[0]!.candidateId;
    const predecessorStream = catalogMergeCandidateStreamId(predecessorId);
    expect(harness.states()[0]).toMatchObject({ status: "has-conflicts" });
    harness.project();

    harness.rows.splice(0, harness.rows.length, ...perPrint);
    const split = await runtime.persistCatalogMergeCandidatesFromObservations(perPrint, context);
    const successorIds = split.candidates.map((candidate) => candidate.candidateId);
    expect(successorIds).toEqual(oracleCandidates(perPrint).map((candidate) => candidate.candidateId));
    expect(successorIds).toHaveLength(3);
    expect(successorIds).not.toContain(predecessorId);
    expect(harness.streams.get(predecessorStream)!.at(-1)).toMatchObject({
      eventType: "catalog.merge-candidate.superseded",
      payload: {
        candidateId: predecessorId,
        successorCandidateIds: [...successorIds].sort(),
        releasedObservationIds: cards.map((row) => row.observation_id).sort(),
      },
    });
    const predecessor = harness.states().find((state) => state.id === predecessorId)!;
    expect(predecessor).toMatchObject({ status: "stale", snapshot: { membership: [] } });
    expect(predecessor.statusReason).toContain(successorIds[0]);
    expectNoDuplicateMembers(harness);
    harness.project();

    const predecessorHistory = [...harness.streams.get(predecessorStream)!];
    const successorStreams = successorIds.map(catalogMergeCandidateStreamId);
    const lengths = () =>
      [predecessorStream, ...successorStreams].map((streamId) => harness.streams.get(streamId)!.length);
    expect(lengths()).toEqual([2, 1, 1, 1]);
    const statesBefore = withoutTimestamps(harness.states());
    const replay = await runtime.persistCatalogMergeCandidatesFromObservations(perPrint, context);
    expect(replay.candidates.map((candidate) => candidate.candidateId)).toEqual(successorIds);
    // A replay is a no-op on every stream, the successors included.
    expect(harness.streams.get(predecessorStream)).toEqual(predecessorHistory);
    expect(lengths()).toEqual([2, 1, 1, 1]);
    expect(withoutTimestamps(harness.states())).toEqual(statesBefore);
    expect(candidateStreamIds(harness)).toHaveLength(4);
    expectNoDuplicateMembers(harness);
  });

  it("commits the split atomically, so a deferral that lands mid-split leaves every observation in one candidate", async () => {
    const harness = createPersistenceHarness(cards);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
    const predecessorId = created.candidates[0]!.candidateId;
    const predecessorStream = catalogMergeCandidateStreamId(predecessorId);
    harness.project();
    const appendToStreams = harness.deps.eventStore.appendToStreams!.bind(harness.deps.eventStore);
    vi.spyOn(harness.deps.eventStore, "appendToStreams").mockImplementationOnce(async (inputs) => {
      // A reviewer defers the whole-set candidate after this import read it.
      await appendCandidateDecision(harness, predecessorStream, {
        type: "DeferCatalogMergeCandidate",
        reason: "Needs print codes.",
        actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
        deferredAt: "2026-12-16T00:00:00.000Z",
      });
      return appendToStreams(inputs);
    });

    harness.rows.splice(0, harness.rows.length, ...perPrint);
    await expect(runtime.persistCatalogMergeCandidatesFromObservations(perPrint, context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    expect(candidateStreamIds(harness)).toEqual([predecessorStream]);
    expect(harness.states()).toHaveLength(1);
    expect(harness.states()[0]).toMatchObject({ id: predecessorId, status: "deferred" });
    expect(harness.states()[0]!.snapshot!.membership).toHaveLength(3);
    expectNoDuplicateMembers(harness);
    const afterConflict = streamSnapshot(harness);

    const retry = await runtime
      .persistCatalogMergeCandidatesFromObservations(perPrint, context)
      .catch((error: unknown) => error);
    expect(retry).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
    expect(retry).toMatchObject({ code: "reviewed-candidate-rekeyed", candidateId: predecessorId });
    expect(streamSnapshot(harness)).toEqual(afterConflict);
  });

  // An independent observation that already forms the candidate perPrint[0] re-keys into.
  const receiver = {
    ...observationRow("obs_glorious_receiver", "card:glorious-receiver"),
    normalized: perPrint[0]!.normalized,
  };

  async function existingReceiver(decision: "defer" | "edit" | null) {
    const harness = createPersistenceHarness([...cards, receiver]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([...cards, receiver], context);
    expect(created.candidates).toHaveLength(2);
    const receiverId = oracleCandidates([receiver])[0]!.candidateId;
    expect(oracleCandidates([perPrint[0]!, receiver]).map((candidate) => candidate.candidateId)).toEqual([receiverId]);
    const predecessorId = created.candidates.find((candidate) => candidate.candidateId !== receiverId)!.candidateId;
    const receiverStream = catalogMergeCandidateStreamId(receiverId);
    const actor = { userId: "usr_reviewer", accountId: "acc_catalog" };
    if (decision === "defer") {
      await appendCandidateDecision(harness, receiverStream, {
        type: "DeferCatalogMergeCandidate",
        reason: "Waiting for the printed rarity.",
        actor,
        deferredAt: "2026-12-16T00:00:00.000Z",
      });
    } else if (decision === "edit") {
      const snapshot = harness.states().find((state) => state.id === receiverId)!.snapshot!;
      await appendCandidateDecision(harness, receiverStream, {
        type: "UpdateCatalogMergeCandidate",
        snapshot: {
          ...snapshot,
          proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, name: "Operator correction" },
        },
        reason: "Reviewer edit.",
        actor,
        updatedAt: "2026-12-16T00:00:00.000Z",
      });
    }
    harness.project();
    harness.rows.splice(0, harness.rows.length, ...perPrint, receiver);
    return { harness, runtime, receiverId, predecessorId };
  }

  it.each(["defer", "edit"] as const)(
    "refuses, naming it, to move a split member into an existing receiver after a %s review decision",
    async (decision) => {
      const { harness, runtime, receiverId } = await existingReceiver(decision);
      const reviewed = harness.states().find((state) => state.id === receiverId)!;
      const before = streamSnapshot(harness);

      const refusal = await runtime
        .persistCatalogMergeCandidatesFromObservations([...perPrint, receiver], context)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
      expect(refusal).toMatchObject({
        code: "rekeyed-into-reviewed-candidate",
        candidateId: receiverId,
        candidateStatus: reviewed.status,
      });
      expect((refusal as Error).message).toContain(`${receiverId} (${reviewed.status})`);
      expect((refusal as Error).message).toContain(perPrint[0]!.observation_id);
      expect(streamSnapshot(harness)).toEqual(before);
      const after = harness.states().find((state) => state.id === receiverId)!;
      expect(after.snapshot!.membership).toHaveLength(1);
      if (decision === "defer") expect(after.status).toBe("deferred");
      else expect(after.snapshot!.proposedCatalogItemFacts).toMatchObject({ name: "Operator correction" });
    },
  );

  it("moves a split member into an existing unreviewed receiver", async () => {
    const { harness, runtime, receiverId, predecessorId } = await existingReceiver(null);

    const result = await runtime.persistCatalogMergeCandidatesFromObservations([...perPrint, receiver], context);

    expect(result.candidates.map((candidate) => candidate.candidateId)).toContain(receiverId);
    const grown = harness.states().find((state) => state.id === receiverId)!;
    expect(grown.snapshot!.membership.map((member) => member.observationId).sort()).toEqual(
      [perPrint[0]!.observation_id, receiver.observation_id].sort(),
    );
    expect(harness.states().find((state) => state.id === predecessorId)).toMatchObject({
      status: "stale",
      snapshot: { membership: [] },
    });
    expectNoDuplicateMembers(harness);
  });

  it("revives the superseded whole-set candidate when a later import regenerates it", async () => {
    const harness = createPersistenceHarness(cards);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
    const predecessorId = created.candidates[0]!.candidateId;
    harness.project();
    harness.rows.splice(0, harness.rows.length, ...perPrint);
    const split = await runtime.persistCatalogMergeCandidatesFromObservations(perPrint, context);
    const successorIds = split.candidates.map((candidate) => candidate.candidateId);
    harness.project();
    expect(harness.streams.get(catalogMergeCandidateStreamId(predecessorId))!.map((event) => event.eventType)).toEqual([
      "catalog.merge-candidate.created",
      "catalog.merge-candidate.superseded",
    ]);

    harness.rows.splice(0, harness.rows.length, ...cards);
    const regenerated = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);

    expect(regenerated.candidates.map((candidate) => candidate.candidateId)).toEqual([predecessorId]);
    const revived = harness.states().find((state) => state.id === predecessorId)!;
    expect(revived.status).not.toBe("stale");
    expect(revived.snapshot!.membership.map((member) => member.observationId).sort()).toEqual(
      cards.map((row) => row.observation_id).sort(),
    );
    for (const successorId of successorIds) {
      expect(harness.states().find((state) => state.id === successorId)!.snapshot!.membership).toEqual([]);
    }
    expectNoDuplicateMembers(harness);
  });

  it("refuses, naming it, to revive a superseded candidate whose history carries a reviewer event", async () => {
    const harness = createPersistenceHarness(cards);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
    const predecessorId = created.candidates[0]!.candidateId;
    const predecessorStream = catalogMergeCandidateStreamId(predecessorId);
    await appendCandidateDecision(harness, predecessorStream, {
      type: "DeferCatalogMergeCandidate",
      reason: "Needs print codes.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      deferredAt: "2026-12-16T00:00:00.000Z",
    });
    await appendCandidateDecision(harness, predecessorStream, {
      type: "SupersedeCatalogMergeCandidate",
      successorCandidateIds: oracleCandidates(perPrint).map((candidate) => candidate.candidateId),
      supersededAt: "2026-12-16T00:00:01.000Z",
    });
    harness.project();
    harness.rows.splice(0, harness.rows.length, ...perPrint);
    await runtime.persistCatalogMergeCandidatesFromObservations(perPrint, context);
    harness.project();
    const stale = harness.states().find((state) => state.id === predecessorId)!;
    expect(stale).toMatchObject({ status: "stale", snapshot: { membership: [] } });
    expect(harness.streams.get(predecessorStream)!.at(-1)!.eventType).toBe("catalog.merge-candidate.superseded");
    const before = streamSnapshot(harness);

    harness.rows.splice(0, harness.rows.length, ...cards);
    const refusal = await runtime
      .persistCatalogMergeCandidatesFromObservations(cards, context)
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
    expect(refusal).toMatchObject({
      code: "rekeyed-into-reviewed-candidate",
      candidateId: predecessorId,
      candidateStatus: "stale",
    });
    expect((refusal as Error).message).toContain(`${predecessorId} (stale)`);
    expect(streamSnapshot(harness)).toEqual(before);
  });

  it("refuses, naming it, when a reviewed candidate keeps its key but loses members to new candidates", async () => {
    const harness = createPersistenceHarness(cards);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
    const predecessorId = created.candidates[0]!.candidateId;
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(predecessorId), {
      type: "DeferCatalogMergeCandidate",
      reason: "Needs print codes.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      deferredAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    const partial = [cards[0]!, ...perPrint.slice(1)];
    expect(oracleCandidates(partial).map((candidate) => candidate.candidateId)).toContain(predecessorId);
    const before = streamSnapshot(harness);

    harness.rows.splice(0, harness.rows.length, ...partial);
    const refusal = await runtime
      .persistCatalogMergeCandidatesFromObservations(partial, context)
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
    expect(refusal).toMatchObject({
      code: "reviewed-candidate-rekeyed",
      candidateId: predecessorId,
      candidateStatus: "deferred",
    });
    expect((refusal as Error).message).toContain(`${predecessorId} (deferred)`);
    expect(streamSnapshot(harness)).toEqual(before);
  });

  it("moves members out of an unreviewed candidate whose key survives in one atomic commit", async () => {
    const harness = createPersistenceHarness(cards);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
    const predecessorId = created.candidates[0]!.candidateId;
    harness.project();
    const partial = [cards[0]!, ...perPrint.slice(1)];
    const appendToStreams = vi.spyOn(harness.deps.eventStore, "appendToStreams");

    harness.rows.splice(0, harness.rows.length, ...partial);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations(partial, context);

    expect(result.candidates.map((candidate) => candidate.candidateId)).toContain(predecessorId);
    expect(result.candidates).toHaveLength(3);
    expect(appendToStreams).toHaveBeenCalledTimes(1);
    expect(appendToStreams.mock.calls[0]![0]).toHaveLength(3);
    expect(harness.states().find((state) => state.id === predecessorId)!.snapshot!.membership).toHaveLength(1);
    expectNoDuplicateMembers(harness);
  });

  it.each(["defer", "ignore", "update"] as const)(
    "refuses before any write when the whole-set predecessor carries a %s review decision",
    async (decision) => {
      const harness = createPersistenceHarness(cards);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      const created = await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
      const predecessorId = created.candidates[0]!.candidateId;
      const streamId = catalogMergeCandidateStreamId(predecessorId);
      const actor = { userId: "usr_reviewer", accountId: "acc_catalog" };
      await appendCandidateDecision(
        harness,
        streamId,
        decision === "defer"
          ? {
              type: "DeferCatalogMergeCandidate",
              reason: "Needs print codes.",
              actor,
              deferredAt: "2026-12-16T00:00:00.000Z",
            }
          : decision === "ignore"
            ? {
                type: "IgnoreCatalogMergeCandidate",
                reason: "Not one card.",
                actor,
                ignoredAt: "2026-12-16T00:00:00.000Z",
              }
            : {
                type: "UpdateCatalogMergeCandidate",
                snapshot: harness.states()[0]!.snapshot!,
                reason: "Reviewer edit.",
                actor,
                updatedAt: "2026-12-16T00:00:00.000Z",
              },
      );
      if (decision === "update") {
        // A later unchanged import clears the edit's status reason; the history still shows the review.
        await runtime.persistCatalogMergeCandidatesFromObservations(cards, context);
        expect(harness.states()[0]).toMatchObject({ status: "has-conflicts", statusReason: null });
      }
      harness.project();
      const before = streamSnapshot(harness);

      harness.rows.splice(0, harness.rows.length, ...perPrint);
      const refusal = await runtime
        .persistCatalogMergeCandidatesFromObservations(perPrint, context)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
      expect(refusal).toMatchObject({ code: "reviewed-candidate-rekeyed", candidateId: predecessorId });
      expect((refusal as Error).message).toContain(predecessorId);
      expect((refusal as Error).message).toContain("A supported review transition is needed");
      expect(streamSnapshot(harness)).toEqual(before);
    },
  );
});

describe("sealed products recorded before their name was part of the merge identity", () => {
  const sealed = ["Booster Pack", "Starter Deck", "Booster Box Case"].map((name, index) => {
    const row = observationRow(`obs_sealed_${index + 1}`, `product:${index + 1}`);
    return {
      ...row,
      normalized: {
        ...normalizedObservation({ ...pokemonFacts(row), name, cardNumber: "" }),
        sealedProductForm: "sealed-product",
        mergeIdentity: {
          tcg: "pokemon",
          productLineName: "Pokemon",
          setName: "Paldea Evolved",
          printedProductName: name,
          collectorNumber: null,
          languageCode: "en",
          productForm: "sealed",
          barcode: null,
        },
      },
    };
  });

  // The candidate these rows had before: one identity for every sealed product in the set.
  async function seedUnnamedCandidate(
    harness: ReturnType<typeof createPersistenceHarness>,
    rows: readonly SourceObservationListRow[],
  ) {
    const [before] = oracleCandidates(
      rows.map((row) => {
        const { sealedProductForm: _form, ...normalized } = row.normalized as typeof row.normalized & {
          sealedProductForm?: string;
        };
        return { ...row, normalized } as SourceObservationListRow;
      }),
    );
    const { candidateId, snapshot } = before!;
    await harness.deps.eventStore.appendToStream({
      streamId: catalogMergeCandidateStreamId(candidateId),
      expectedVersion: "no_stream",
      context,
      events: decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
        type: "CreateCatalogMergeCandidate",
        candidateId,
        snapshot,
        createdAt: "2026-06-24T12:00:00.000Z",
      }).map((event) => ({ eventType: event.type, payload: event.data })),
    });
    harness.project();
    return candidateId;
  }

  async function promote(harness: ReturnType<typeof createPersistenceHarness>, candidateId: string) {
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed product.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
  }

  it("replaces one blocked set-wide candidate with a ready candidate per product", async () => {
    const harness = createPersistenceHarness(sealed);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const blockedId = await seedUnnamedCandidate(harness, sealed);
    expect(harness.states()[0]).toMatchObject({ status: "has-conflicts" });

    const result = await runtime.persistCatalogMergeCandidatesFromObservations(sealed, context, {
      preserveTerminalProviderReplays: true,
    });

    expect(result.candidates.map((candidate) => candidate.snapshot.proposedCatalogItemFacts.name).sort()).toEqual([
      "Booster Box Case",
      "Booster Pack",
      "Starter Deck",
    ]);
    const states = harness.states();
    expect(states.find((state) => state.id === blockedId)).toMatchObject({
      status: "stale",
      snapshot: { membership: [] },
    });
    expect(states.filter((state) => state.id !== blockedId).map((state) => state.status)).toEqual([
      "ready",
      "ready",
      "ready",
    ]);
    expectNoDuplicateMembers(harness);
  });

  it("replays a promoted product under its first identity when its provider facts change and a second product arrives", async () => {
    const [first, second] = sealed;
    const harness = createPersistenceHarness([first!]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, first!);
    const promotedId = await seedUnnamedCandidate(harness, [first!]);
    await promote(harness, promotedId);
    const promotedHistory = [...harness.streams.get(catalogMergeCandidateStreamId(promotedId))!];

    const changed = {
      ...first!,
      sync_run_id: "job_sync_2",
      source_record_hash: "obs_sealed_1-hash-2",
      normalized: { ...first!.normalized, releaseDate: "2023-06-09" },
    };
    await recordSourceObservation(harness, changed);
    harness.rows.splice(0, harness.rows.length, changed, second!);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([changed, second!], context, {
      preserveTerminalProviderReplays: true,
    });

    expect(result.reviewedEvidenceChangedCandidateIds).toEqual([promotedId]);
    expect(harness.streams.get(catalogMergeCandidateStreamId(promotedId))).toEqual(promotedHistory);
    expect(candidateStreamIds(harness)).toHaveLength(2);
    expectNoDuplicateMembers(harness);
  });

  it("replays a promoted product through an extension repost without a write", async () => {
    const [first] = sealed;
    const harness = createPersistenceHarness([first!]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const promotedId = await seedUnnamedCandidate(harness, [first!]);
    await promote(harness, promotedId);
    const before = streamSnapshot(harness);

    const result = await runtime.persistCatalogMergeCandidatesFromObservations([first!], context, {
      preserveUnchangedTerminalCandidates: true,
    });

    expect(result.candidates.map((candidate) => candidate.candidateId)).toEqual([promotedId]);
    expect(streamSnapshot(harness)).toEqual(before);
  });

  it("keeps a promoted product's review when an extension repost reads its form and year differently", async () => {
    const [first, second] = sealed;
    const harness = createPersistenceHarness([first!]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, first!);
    const { candidates } = await runtime.persistCatalogMergeCandidatesFromObservations([first!], context);
    const promotedId = candidates[0]!.candidateId;
    harness.project();
    await promote(harness, promotedId);
    const promotedHistory = [...harness.streams.get(catalogMergeCandidateStreamId(promotedId))!];

    const changed = {
      ...first!,
      source_record_hash: "obs_sealed_1-hash-2",
      normalized: { ...first!.normalized, sealedProductForm: "booster-pack", releaseYear: 2023 },
    };
    await recordSourceObservation(harness, changed);
    harness.rows.splice(0, harness.rows.length, changed, second!);
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([changed, second!], context, {
      preserveUnchangedTerminalCandidates: true,
      preserveTerminalProviderReplays: true,
    });

    expect(result.reviewedEvidenceChangedCandidateIds).toEqual([promotedId]);
    expect(harness.streams.get(catalogMergeCandidateStreamId(promotedId))).toEqual(promotedHistory);
    expect(candidateStreamIds(harness)).toHaveLength(2);
    expectNoDuplicateMembers(harness);
  });

  const review = { reason: "Reviewed product.", actor: { userId: "usr_reviewer", accountId: "acc_catalog" } };
  const decisions = {
    deferred: () => ({
      type: "DeferCatalogMergeCandidate" as const,
      ...review,
      deferredAt: "2026-12-16T00:00:00.000Z",
    }),
    edited: (snapshot: CatalogMergeCandidateReviewSnapshot) => ({
      type: "UpdateCatalogMergeCandidate" as const,
      ...review,
      snapshot,
      updatedAt: "2026-12-16T00:00:00.000Z",
    }),
    rejected: () => ({
      type: "IgnoreCatalogMergeCandidate" as const,
      ...review,
      ignoredAt: "2026-12-16T00:00:00.000Z",
    }),
  };

  it.each(["deferred", "edited", "rejected"] as const)(
    "keeps a %s product in its first candidate when its provider facts change and a second product arrives",
    async (decision) => {
      const [first, second] = sealed;
      const harness = createPersistenceHarness([first!]);
      const runtime = createSourceObservationMergeCandidateRuntime({
        deps: harness.deps,
        profileVersions: staticCatalogProviderIntegrationProfileVersions,
      });
      await recordSourceObservation(harness, first!);
      const reviewedId = await seedUnnamedCandidate(harness, [first!]);
      await appendCandidateDecision(
        harness,
        catalogMergeCandidateStreamId(reviewedId),
        decisions[decision](harness.states()[0]!.snapshot!),
      );
      harness.project();

      const changed = {
        ...first!,
        sync_run_id: "job_sync_2",
        source_record_hash: "obs_sealed_1-hash-2",
        normalized: { ...first!.normalized, releaseDate: "2023-06-09" },
      };
      await recordSourceObservation(harness, changed);
      harness.rows.splice(0, harness.rows.length, changed, second!);
      await runtime.persistCatalogMergeCandidatesFromObservations([changed, second!], context, {
        preserveTerminalProviderReplays: true,
      });

      const states = harness.states();
      expect(states).toHaveLength(2);
      expect(states.find((state) => state.id === reviewedId)!.snapshot!.membership).toMatchObject([
        { observationId: first!.observation_id },
      ]);
      expectNoDuplicateMembers(harness);
    },
  );

  it("refuses to divide one review decision between several products", async () => {
    const harness = createPersistenceHarness(sealed);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const deferredId = await seedUnnamedCandidate(harness, sealed);
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(deferredId), decisions.deferred());
    harness.project();
    const before = streamSnapshot(harness);

    await expect(
      runtime.persistCatalogMergeCandidatesFromObservations(sealed, context, { preserveTerminalProviderReplays: true }),
    ).rejects.toMatchObject({ code: "reviewed-candidate-rekeyed", candidateId: deferredId });
    expect(streamSnapshot(harness)).toEqual(before);
  });

  it("does not start a second candidate when another record of a promoted product arrives alone", async () => {
    const [first, second] = sealed;
    const harness = createPersistenceHarness([first!]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, first!);
    const promotedId = await seedUnnamedCandidate(harness, [first!]);
    await promote(harness, promotedId);

    // A different product in the same set gets its own candidate.
    harness.rows.splice(0, harness.rows.length, second!);
    const other = await runtime.persistCatalogMergeCandidatesFromObservations([second!], context, {
      preserveTerminalProviderReplays: true,
    });
    expect(other.candidates.map((candidate) => candidate.candidateId)).not.toContain(promotedId);

    harness.project();
    const before = streamSnapshot(harness);
    const again = { ...second!, observation_id: "obs_sealed_other", normalized: first!.normalized };
    harness.rows.push(again);
    await expect(
      runtime.persistCatalogMergeCandidatesFromObservations([again], context, {
        preserveTerminalProviderReplays: true,
      }),
    ).rejects.toThrow(/terminal/i);
    expect(streamSnapshot(harness)).toEqual(before);
  });

  it("gives a held candidate to only one of two products that share a display name", async () => {
    const [first, second] = sealed;
    const harness = createPersistenceHarness([first!]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const heldId = await seedUnnamedCandidate(harness, [first!]);

    // The held record can no longer be matched, so only the printed name says which product continues it.
    const sameName = { ...second!, normalized: first!.normalized };
    const otherPrint = {
      ...observationRow("obs_sealed_other_print", "product:other-print"),
      normalized: {
        ...first!.normalized,
        mergeIdentity: { ...first!.normalized.mergeIdentity, printedProductName: "Booster Pack (Retail)" },
      },
    };
    harness.rows.splice(0, harness.rows.length, { ...first!, status: "rejected" }, sameName, otherPrint);
    await runtime.persistCatalogMergeCandidatesFromObservations([sameName, otherPrint], context, {
      preserveTerminalProviderReplays: true,
    });

    const states = harness.states();
    expect(states).toHaveLength(2);
    expect(
      states.find((state) => state.id === heldId)!.snapshot!.membership.map((member) => member.observationId),
    ).toEqual([sameName.observation_id]);
    expectNoDuplicateMembers(harness);
  });
});

describe("large sets with old provider payloads", () => {
  // MTGJSON cards imported before 2026-12-19 carry their whole set in every revision.
  const wholeSet = {
    cards: Array.from({ length: 3_000 }, (_, index) => ({ number: String(index), text: "x".repeat(60) })),
  };

  async function reviewedTimeSpiral() {
    const { mtgjson, scryfall } = await timeSpiralRows();
    const harness = createPersistenceHarness([mtgjson, scryfall], timeSpiralMappings());
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, { ...mtgjson, source_record_hash: "older" }, wholeSet);
    await recordSourceObservation(harness, mtgjson, wholeSet);
    await recordSourceObservation(harness, scryfall);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([mtgjson, scryfall], context);
    const { candidateId, snapshot } = created.candidates[0]!;
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed print.",
      conflictResolutions: snapshot.conflicts.map((conflict) => ({
        conflictCode: conflict.code,
        fieldPath: conflict.fieldPath,
        observationIds: conflict.observationIds,
        chosenValue: conflict.proposedValue,
        reason: "Checked against the card.",
      })),
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    return { harness, runtime, mtgjson, scryfall, candidateId };
  }

  it("compares a reviewed candidate without loading its members' payloads, reading each member once", async () => {
    const { harness, runtime, mtgjson, scryfall, candidateId } = await reviewedTimeSpiral();
    const next = {
      ...scryfall,
      sync_run_id: "job_time_spiral_run_2",
      normalized: {
        ...scryfall.normalized,
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:14900" }],
      },
    } as SourceObservationListRow;
    const magic = scryfall.normalized as SourceObservationMagicCardPrintNormalized;
    const unreviewed = {
      ...next,
      observation_id: "obs_scryfall_tsp_158",
      external_key: "card:scryfall-158",
      normalized: {
        ...magic,
        name: "Gemhide Sliver",
        cardNumber: "158",
        mergeIdentity: { ...magic.mergeIdentity, printedProductName: "Gemhide Sliver", collectorNumber: "158" },
      },
    } as SourceObservationListRow;
    await recordSourceObservation(harness, next);
    await recordSourceObservation(harness, unreviewed);
    harness.rows.splice(0, harness.rows.length, mtgjson, next, unreviewed);

    const { eventStore } = harness.deps;
    const read = eventStore.readStream.bind(eventStore);
    const loaded = new Map<string, number>();
    const calls = vi.spyOn(eventStore, "readStream").mockImplementation(async (input) => {
      const events = await read(input);
      loaded.set(input.streamId, (loaded.get(input.streamId) ?? 0) + JSON.stringify(events).length);
      return events;
    });
    const progress: unknown[] = [];
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([next, unreviewed], context, {
      preserveTerminalProviderReplays: true,
      onProgress: (step) => void progress.push(step),
    });

    // The references of both members were read, so the decision is the one the full histories give.
    expect(result.reviewedEvidenceChangedCandidateIds).toEqual([candidateId]);
    expect(result.reviewedCatalogItemReferenceRefreshesPendingApplication).toBe(1);
    // The new card has no review to compare, so it is not part of the progress.
    expect(result.candidates).toHaveLength(2);
    expect(progress).toEqual([{ stage: "comparing-reviewed-candidates", completed: 1, total: 1 }]);
    const mtgjsonStream = sourceObservationStreamId(mtgjson.observation_id);
    const stored = JSON.stringify(harness.streams.get(mtgjsonStream)).length;
    expect(stored).toBeGreaterThan(500_000);
    expect(loaded.get(mtgjsonStream)).toBeLessThan(stored / 10);
    for (const member of [mtgjson, next]) {
      const memberStream = sourceObservationStreamId(member.observation_id);
      expect(calls.mock.calls.filter(([input]) => input.streamId === memberStream)).toHaveLength(1);
    }
  });

  it("does not treat a member with an incomplete payload as reviewed evidence", async () => {
    const { harness, runtime, mtgjson, scryfall } = await reviewedTimeSpiral();
    harness.streams.get(sourceObservationStreamId(mtgjson.observation_id))!.pop();
    await expect(
      runtime.persistCatalogMergeCandidatesFromObservations([mtgjson, scryfall], context, {
        preserveTerminalProviderReplays: true,
      }),
    ).rejects.toThrow("Terminal Catalog Merge Candidates cannot be changed.");
  });
});

describe("YGOPRODeck per-print re-key against reviewed whole-set candidates (#12660)", () => {
  it("keeps a reviewed single-print set's candidate ID and snapshot when its print gains a collector number", async () => {
    const [old] = ygoprodeckRows(["Victorious Card"], { perPrint: false });
    const [next] = ygoprodeckRows(["Victorious Card"], { perPrint: true });
    expect(next!.source_record_hash).toBe(old!.source_record_hash);
    const oldId = ygoprodeckOracle([old!])[0]!.candidateId;
    const newId = ygoprodeckOracle([next!])[0]!.candidateId;
    expect(newId).not.toBe(oldId);

    const harness = createPersistenceHarness([old!], [ygoprodeckScopeMapping()]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, old!);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([old!], context);
    expect(created.candidates.map((candidate) => candidate.candidateId)).toEqual([oldId]);
    const streamId = catalogMergeCandidateStreamId(oldId);
    await appendCandidateDecision(harness, streamId, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed single print.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    const promotedHistory = [...harness.streams.get(streamId)!];

    await recordSourceObservation(harness, next!);
    harness.rows.splice(0, harness.rows.length, next!);
    for (let replay = 0; replay < 2; replay += 1) {
      const result = await runtime.persistCatalogMergeCandidatesFromObservations([next!], context, {
        preserveTerminalProviderReplays: true,
      });
      expect(result.candidates.map((candidate) => candidate.candidateId)).toEqual([oldId]);
      expect(result.candidates[0]!.snapshot).toEqual(harness.states()[0]!.snapshot);
    }
    expect(harness.streams.get(streamId)).toEqual(promotedHistory);
    expect(candidateStreamIds(harness)).toEqual([streamId]);
  });

  it("returns additive external references for an already-promoted Catalog Item", async () => {
    const [base] = ygoprodeckRows(["Victorious Card"], { perPrint: false });
    const old = {
      ...base!,
      promoted_catalog_item_id: "cat_reviewed_victorious",
      normalized: {
        ...base!.normalized,
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:107009" }],
      },
    } as SourceObservationListRow;
    const next = {
      ...old,
      sync_run_id: "job_ygoprodeck_sync_2",
      observed_at: "2026-12-17T00:00:00.000Z",
      updated_at: "2026-12-17T00:00:00.000Z",
      normalized: {
        ...old.normalized,
        externalCatalogItemReferences: [
          { providerKey: "tcgplayer", externalKey: "product:107009" },
          { providerKey: "cardmarket", externalKey: "product:660213" },
        ],
      },
    } as SourceObservationListRow;
    const harness = createPersistenceHarness([old], [ygoprodeckScopeMapping()]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, old);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([old], context);
    const candidateId = created.candidates[0]!.candidateId;
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed card.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    const candidateState = harness.states().find((state) => state.id === candidateId)!;
    const planFingerprint = `sha256:${"a".repeat(64)}`;
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "PlanCatalogMergeCandidatePromotion",
      plan: {
        approvalVersion: 1,
        jobId: "job_reviewed_victorious",
        unitId: "unit_reviewed_victorious",
        catalogItemId: "cat_reviewed_victorious",
        mode: "refresh",
        targetBaseline: { streamVersion: 1, status: "active" },
        identityFingerprint: candidateState.snapshot!.identityFingerprint,
        membership: candidateState.snapshot!.membership,
        profiles: [
          { providerKey: "ygoprodeck", profileKey: "yugioh-card-reference-data", profileVersion: "2026.06.19" },
        ],
        catalogMapping: {},
        referenceRecordIds: {},
        assetPlan: null,
        commands: [{ type: "LinkExternalCatalogItemReference" }],
        planFingerprint,
      },
      plannedAt: "2026-12-16T00:00:01.000Z",
    });
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "RecordCatalogMergeCandidatePromotionApplied",
      application: {
        approvalVersion: 1,
        catalogItemId: "cat_reviewed_victorious",
        appliedMode: "refresh",
        planFingerprint,
        jobId: "job_reviewed_victorious",
        unitId: "unit_reviewed_victorious",
      },
      appliedAt: "2026-12-16T00:00:02.000Z",
    });
    harness.rows.splice(0, harness.rows.length, next);
    await recordSourceObservation(harness, next);

    const linked: CatalogItemEvent[] = [];
    let itemState: CatalogItemState = { ...initialCatalogItemState, id: "cat_reviewed_victorious" };
    const result = await runtime.persistCatalogMergeCandidatesFromObservations([next], context, {
      preserveTerminalProviderReplays: true,
      onReviewedCatalogItemReferenceRefresh: async (refresh) => {
        for (const reference of refresh.references) {
          const events = decideCatalogItem(itemState, {
            type: "LinkExternalCatalogItemReference",
            providerKey: reference.providerKey,
            externalKey: reference.externalKey,
          });
          linked.push(...events);
          itemState = events.reduce(evolveCatalogItem, itemState);
        }
      },
    });

    expect(result.reviewedCatalogItemReferenceRefreshes).toEqual([
      {
        candidateId,
        catalogItemId: "cat_reviewed_victorious",
        references: [{ providerKey: "cardmarket", externalKey: "product:660213" }],
      },
    ]);
    expect(linked).toHaveLength(1);
    expect(
      harness.states().find((state) => state.id === candidateId)!.snapshot!.proposedExternalCatalogItemReferences,
    ).toEqual([{ providerKey: "tcgplayer", externalKey: "product:107009" }]);

    await recordSourceObservation(harness, next);
    await runtime.persistCatalogMergeCandidatesFromObservations([next], context, {
      preserveTerminalProviderReplays: true,
      onReviewedCatalogItemReferenceRefresh: async (refresh) => {
        for (const reference of refresh.references) {
          const events = decideCatalogItem(itemState, {
            type: "LinkExternalCatalogItemReference",
            providerKey: reference.providerKey,
            externalKey: reference.externalKey,
          });
          linked.push(...events);
          itemState = events.reduce(evolveCatalogItem, itemState);
        }
      },
    });
    expect(linked).toHaveLength(1);
  });

  it("waits to link additive references until a candidate promotion is applied", async () => {
    const [base] = ygoprodeckRows(["Victorious Card"], { perPrint: false });
    const old = {
      ...base!,
      promoted_catalog_item_id: "cat_not_applied",
      normalized: {
        ...base!.normalized,
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:107009" }],
      },
    } as SourceObservationListRow;
    const next = {
      ...old,
      sync_run_id: "job_ygoprodeck_sync_2",
      observed_at: "2026-12-17T00:00:00.000Z",
      updated_at: "2026-12-17T00:00:00.000Z",
      normalized: {
        ...old.normalized,
        externalCatalogItemReferences: [
          { providerKey: "tcgplayer", externalKey: "product:107009" },
          { providerKey: "cardmarket", externalKey: "product:660213" },
        ],
      },
    } as SourceObservationListRow;
    const harness = createPersistenceHarness([old], [ygoprodeckScopeMapping()]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, old);
    const created = await runtime.persistCatalogMergeCandidatesFromObservations([old], context);
    const candidateId = created.candidates[0]!.candidateId;
    const reviewedSnapshot = harness.states().find((state) => state.id === candidateId)!.snapshot!;
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "UpdateCatalogMergeCandidate",
      snapshot: { ...reviewedSnapshot, proposedExternalCatalogItemReferences: [] },
      reason: "Reviewer intentionally dropped the provider reference.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      updatedAt: "2026-12-16T00:00:00.000Z",
    });
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed card, awaiting application.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.rows.splice(0, harness.rows.length, next);
    await recordSourceObservation(harness, next);

    const result = await runtime.persistCatalogMergeCandidatesFromObservations([next], context, {
      preserveTerminalProviderReplays: true,
    });

    expect(result.reviewedCatalogItemReferenceRefreshes).toEqual([]);
    expect(result.reviewedCatalogItemReferenceRefreshesPendingApplication).toBe(1);
    expect(result.reviewedEvidenceChangedCandidateIds).toEqual([candidateId]);
  });

  it("refuses to keep a promoted single print whose mapped evidence changed under the same source hash", async () => {
    const [old] = ygoprodeckRows(["Victorious Card"], { perPrint: false });
    const [perPrint] = ygoprodeckRows(["Victorious Card"], { perPrint: true });
    // The source hash can omit mapped evidence, so it stays the same while the name and rarity move.
    const changed = {
      ...perPrint!,
      normalized: {
        ...perPrint!.normalized,
        name: "Glorious Card",
        rarity: "Ultra Rare",
        mergeIdentity: { ...perPrint!.normalized.mergeIdentity, printedProductName: "Glorious Card" },
      },
    } as SourceObservationListRow;
    expect(changed.source_record_hash).toBe(old!.source_record_hash);
    const oldId = ygoprodeckOracle([old!])[0]!.candidateId;

    const harness = createPersistenceHarness([old!], [ygoprodeckScopeMapping()]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    await recordSourceObservation(harness, old!);
    await runtime.persistCatalogMergeCandidatesFromObservations([old!], context);
    const streamId = catalogMergeCandidateStreamId(oldId);
    await appendCandidateDecision(harness, streamId, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed single print.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      promotedAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    await recordSourceObservation(harness, changed);
    const before = streamSnapshot(harness);

    harness.rows.splice(0, harness.rows.length, changed);
    const refusal = await runtime
      .persistCatalogMergeCandidatesFromObservations([changed], context, { preserveTerminalProviderReplays: true })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
    expect(refusal).toMatchObject({
      code: "reviewed-candidate-rekeyed",
      candidateId: oldId,
      candidateStatus: "promoted",
    });
    expect(streamSnapshot(harness)).toEqual(before);
    expect(harness.states().find((state) => state.id === oldId)!.snapshot!.proposedCatalogItemFacts).toMatchObject({
      name: "Victorious Card",
    });
  });

  it("refuses, naming the candidate, when a reviewed multi-print set splits into one candidate per print", async () => {
    const names = ["Victorious Card", "Glorious Card"];
    const old = ygoprodeckRows(names, { perPrint: false });
    const next = ygoprodeckRows(names, { perPrint: true });
    const harness = createPersistenceHarness(old, [ygoprodeckScopeMapping()]);
    const runtime = createSourceObservationMergeCandidateRuntime({
      deps: harness.deps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
    });
    const created = await runtime.persistCatalogMergeCandidatesFromObservations(old, context);
    expect(created.candidates).toHaveLength(1);
    const candidateId = created.candidates[0]!.candidateId;
    await appendCandidateDecision(harness, catalogMergeCandidateStreamId(candidateId), {
      type: "IgnoreCatalogMergeCandidate",
      reason: "Whole set is not one card.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      ignoredAt: "2026-12-16T00:00:00.000Z",
    });
    harness.project();
    const before = streamSnapshot(harness);

    harness.rows.splice(0, harness.rows.length, ...next);
    const refusal = await runtime
      .persistCatalogMergeCandidatesFromObservations(next, context, { preserveTerminalProviderReplays: true })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CatalogMergeCandidateRekeyRefusal);
    expect(refusal).toMatchObject({ code: "reviewed-candidate-rekeyed", candidateId, candidateStatus: "rejected" });
    expect((refusal as Error).message).toContain(`${candidateId} (rejected)`);
    expect(streamSnapshot(harness)).toEqual(before);
  });
});

function oracleCandidates(rows: readonly SourceObservationListRow[]) {
  return buildCatalogMergeCandidatesFromObservations(rows, {
    addedAt: "2026-07-14T12:00:00.000Z",
    acceptedScopeMappings: [acceptedScopeMapping()],
    providerUnitKeyByObservationId: pokemonUnitKeys(rows),
  }).candidates;
}

async function appendCandidateDecision(
  harness: ReturnType<typeof createPersistenceHarness>,
  streamId: string,
  command: Parameters<typeof decideCatalogMergeCandidate>[1],
) {
  const history = harness.streams.get(streamId)!;
  const state = history.reduce(
    (current, event) =>
      evolveCatalogMergeCandidate(current, {
        type: event.eventType,
        data: event.payload,
      } as CatalogMergeCandidateEvent),
    initialCatalogMergeCandidateState,
  );
  await harness.deps.eventStore.appendToStream({
    streamId,
    expectedVersion: history.length,
    context,
    events: decideCatalogMergeCandidate(state, command).map((event) => ({
      eventType: event.type,
      payload: event.data,
    })),
  });
}

// The provider evidence a terminal replay check reads: the observation's recorded revisions.
async function recordSourceObservation(
  harness: ReturnType<typeof createPersistenceHarness>,
  row: SourceObservationListRow,
  sourcePayload: JsonObject = { fixture: row.external_key },
) {
  const streamId = sourceObservationStreamId(row.observation_id);
  const history = harness.streams.get(streamId) ?? [];
  const state = history.reduce(
    (current, event) => evolveSourceObservation(current, { type: event.eventType, data: event.payload } as never),
    initialSourceObservationState,
  );
  const events = decideSourceObservation(state, {
    type: "RecordSourceObservation",
    observationId: row.observation_id,
    syncRunId: row.sync_run_id,
    providerKey: row.provider_key,
    externalKey: row.external_key,
    sourceUrl: row.source_url,
    languageCode: row.language_code,
    sourceRecordHash: row.source_record_hash,
    observedAt: row.observed_at,
    sourceProfileKey: row.source_profile_key,
    sourceProfileVersion: row.source_profile_version,
    sourceMappingFingerprint: row.source_mapping_fingerprint,
    normalized: row.normalized,
    sourcePayload,
  });
  await harness.deps.eventStore.appendToStream({
    streamId,
    expectedVersion: history.length === 0 ? "no_stream" : history.length,
    context,
    events: events.map((event) => ({ eventType: event.type, payload: event.data })),
  });
}

function candidateStreamIds(harness: ReturnType<typeof createPersistenceHarness>) {
  return [...harness.streams.keys()].filter((streamId) => streamId.startsWith("catalog.merge-candidate-")).sort();
}

function streamSnapshot(harness: ReturnType<typeof createPersistenceHarness>) {
  return new Map([...harness.streams].map(([streamId, events]) => [streamId, [...events]]));
}

// YGOPRODeck rows before and after a print code became the collector number. The observation and
// its source hash are unchanged; only the mapping (and so the merge identity) moved. The historical
// rows are pinned without a card number or merge collector number, whatever today's mapping emits.
function ygoprodeckRows(names: readonly string[], options: Readonly<{ perPrint: boolean }>) {
  return names.map((name, index) => {
    const setCode = `VICT-EN${String(index + 1).padStart(3, "0")}`;
    const selectedPrint = {
      set_name: "Victorious Set",
      set_code: setCode,
      set_rarity: "Common",
      set_rarity_code: "(C)",
    };
    const observation = requireCatalogProviderSourceObservation({
      contract: ygoprodeckYugiohCardReferenceSourceObservationMappingContract,
      payload: {
        kind: "single-card",
        card: {
          id: 20_000_000 + index,
          name,
          type: "Normal Monster",
          frameType: "normal",
          desc: "Card text.",
          race: "Warrior",
          attribute: "LIGHT",
          card_sets: [selectedPrint],
          card_images: [
            { id: 20_000_000 + index, image_url: `https://images.ygoprodeck.com/images/cards/${index}.jpg` },
          ],
        },
        selectedPrint,
        sourceUrl: "https://db.ygoprodeck.com/api/v7/cardinfo.php?cardset=Victorious%20Set",
      },
      observedAt: "2026-12-16T00:00:00.000Z",
    });
    const { cardNumber: _cardNumber, ...historical } = observation.normalized as typeof observation.normalized & {
      cardNumber?: string;
    };
    const { collectorNumber: _collectorNumber, ...historicalMergeIdentity } = observation.normalized
      .mergeIdentity as typeof observation.normalized.mergeIdentity & { collectorNumber?: string };
    const normalized = options.perPrint
      ? {
          ...historical,
          cardNumber: setCode,
          mergeIdentity: { ...historicalMergeIdentity, collectorNumber: setCode },
        }
      : { ...historical, mergeIdentity: historicalMergeIdentity };
    return {
      ...observationRow(observation.observationId, observation.externalKey),
      sync_run_id: options.perPrint ? "job_ygoprodeck_sync_2" : "job_ygoprodeck_sync_1",
      provider_key: observation.providerKey,
      source_url: observation.sourceUrl,
      source_record_hash: observation.sourceRecordHash,
      observed_at: observation.observedAt,
      source_profile_key: observation.sourceProfileKey,
      source_profile_version: observation.sourceProfileVersion,
      source_mapping_fingerprint: options.perPrint
        ? `${observation.sourceMappingFingerprint}:per-print`
        : observation.sourceMappingFingerprint,
      normalized,
    } as SourceObservationListRow;
  });
}

function ygoprodeckOracle(rows: readonly SourceObservationListRow[]) {
  return buildCatalogMergeCandidatesFromObservations(rows, {
    addedAt: "2026-12-16T00:00:00.000Z",
    acceptedScopeMappings: [ygoprodeckScopeMapping()],
    providerUnitKeyByObservationId: Object.fromEntries(
      rows.map((row) => [row.observation_id, YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY]),
    ),
  }).candidates;
}

function ygoprodeckScopeMapping(): ProviderScopeMappingRow {
  return {
    ...acceptedScopeMapping(),
    mapping_id: "map_ygoprodeck_victorious_set",
    scope_record_id: "ref_victorious_set",
    provider_key: "ygoprodeck",
    unit_key: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    set_id: null,
    set_name: "Victorious Set",
  };
}

function createHarness(canonicalMembers = false) {
  const { eventStore, streams } = createInMemoryEventStore();
  const observations = [
    observationRow("obs_tcgdex_054", "sv2-054"),
    observationRow("obs_tcgdex_054_refresh", "sv2-054-refresh"),
  ];
  const db: PgQueryable = {
    query: async <Row>(text: string) => {
      const rows = text.includes("FROM catalog_source_observations") ? observations : [acceptedScopeMapping()];
      return { rows: rows as Row[], rowCount: rows.length };
    },
  };
  const runtime = createSourceObservationMergeCandidateRuntime({
    deps: {
      eventStore,
      checkpointStore: {
        loadCheckpoint: async () => "0" as never,
        saveCheckpoint: async () => undefined,
      },
      db,
    },
    profileVersions: staticCatalogProviderIntegrationProfileVersions,
    loadObservationRows: canonicalMembers
      ? async (ids) => observations.filter((row) => ids.includes(row.observation_id))
      : undefined,
  });

  return {
    db,
    observations,
    eventStore,
    streams,
    runtime,
    services: runtime.services,
    generate: () => runtime.persistCatalogMergeCandidatesFromObservations(observations, context),
    // A later sync run of the same provider records, so the next generation really refreshes.
    resync: (syncRunId: string) =>
      observations.splice(0, observations.length, ...observations.map((row) => ({ ...row, sync_run_id: syncRunId }))),
    // A candidate stream created from `snapshot` as the domain creates one.
    seedCandidate: async (candidateId: string, snapshot: CatalogMergeCandidateReviewSnapshot) => {
      const events = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
        type: "CreateCatalogMergeCandidate",
        candidateId,
        snapshot,
        createdAt: "2026-06-24T12:00:00.000Z",
      });
      await eventStore.appendToStream({
        streamId: catalogMergeCandidateStreamId(candidateId),
        expectedVersion: "no_stream",
        context,
        events: events.map((event) => ({ eventType: event.type, payload: event.data })),
      });
      return { candidateId, snapshot, version: events.length };
    },
  };
}

function createPersistenceHarness(
  initialRows: SourceObservationListRow[],
  mappings: readonly ProviderScopeMappingRow[] = [acceptedScopeMapping()],
) {
  const { eventStore, streams } = createInMemoryEventStore();
  const rows = [...initialRows];
  let projected: Array<{ candidate_id: string; scope_record_id: string }> = [];
  function states() {
    return [...streams.entries()]
      .filter(([streamId]) => streamId.startsWith("catalog.merge-candidate-"))
      .map(([, events]) =>
        events.reduce(
          (state, event) =>
            evolveCatalogMergeCandidate(state, {
              type: event.eventType,
              data: event.payload,
            } as CatalogMergeCandidateEvent),
          initialCatalogMergeCandidateState,
        ),
      );
  }
  const deps: Parameters<typeof createSourceObservationMergeCandidateRuntime>[0]["deps"] = {
    eventStore,
    checkpointStore: {
      loadCheckpoint: async () => "0" as never,
      saveCheckpoint: async () => undefined,
    },
    db: {
      query: async <Row>(text: string, values?: readonly unknown[]) => {
        if (text.includes("FROM catalog_source_observations")) {
          const requestedIds = values?.[0];
          let resultRows = Array.isArray(requestedIds)
            ? rows.filter((row) => requestedIds.includes(row.observation_id))
            : rows;
          const limit = /LIMIT\s+(\d+)/i.exec(text);
          if (limit) resultRows = resultRows.slice(0, Number(limit[1]));
          return { rows: resultRows as Row[], rowCount: resultRows.length };
        }
        if (text.includes("FROM catalog_merge_candidates")) {
          const scopes = values?.[0];
          const resultRows = projected.filter((row) => Array.isArray(scopes) && scopes.includes(row.scope_record_id));
          return { rows: resultRows as Row[], rowCount: resultRows.length };
        }
        return { rows: [...mappings] as Row[], rowCount: mappings.length };
      },
    },
  };

  return {
    deps,
    rows,
    streams,
    states,
    project: () => {
      projected = states().flatMap((state) =>
        state.id && state.snapshot
          ? [{ candidate_id: state.id, scope_record_id: state.snapshot.identity.scopeRecordId }]
          : [],
      );
    },
  };
}

function acceptedScopeMapping(): ProviderScopeMappingRow {
  return {
    mapping_id: "map_tcgdex_scope_paldea_evolved",
    scope_record_id: "scope_paldea_evolved",
    provider_key: "tcgdex",
    unit_key: "tcgdex:pokemon:single-card:source-observation-import",
    product_line_id: null,
    series_id: null,
    set_id: "sv2",
    set_name: "Paldea Evolved",
    language_coordinates: { languageCode: "en" },
    confidence: "exact",
    review_status: "accepted",
    provenance: {},
    evidence: {},
    last_actor: "usr_reviewer",
    last_reason: "verified",
    policy_version: "scope-mapping-v1",
    proposed_at: "2026-06-24T10:00:00.000Z",
    reviewed_at: "2026-06-24T10:05:00.000Z",
    updated_at: "2026-06-24T10:05:00.000Z",
  };
}

function pokemonUnitKeys(rows: readonly SourceObservationListRow[]) {
  return Object.fromEntries(
    rows.map((row) => [row.observation_id, "tcgdex:pokemon:single-card:source-observation-import"]),
  );
}

function pokemonFacts(row: SourceObservationListRow) {
  if (row.normalized.kind !== "pokemon-card") throw new Error("Expected Pokemon fixture");
  return row.normalized;
}

function withoutTimestamps(value: unknown) {
  return JSON.parse(JSON.stringify(value, (key, item: unknown) => (/(?:At|_at)$/.test(key) ? undefined : item)));
}

function expectOracle(
  result: ReturnType<typeof buildCatalogMergeCandidatesFromObservations>,
  rows: readonly SourceObservationListRow[],
  mappings: readonly ProviderScopeMappingRow[],
) {
  const oracle = buildCatalogMergeCandidatesFromObservations(rows, {
    addedAt: "2026-07-14T12:00:00.000Z",
    acceptedScopeMappings: mappings,
    providerUnitKeyByObservationId: Object.fromEntries(
      rows.map((row) => [
        row.observation_id,
        row.provider_key === "tcgdex"
          ? "tcgdex:pokemon:single-card:source-observation-import"
          : `${row.provider_key}:mtg:single-card:reference-data`,
      ]),
    ),
  });
  expect(withoutTimestamps(result.candidates)).toEqual(withoutTimestamps(oracle.candidates));
}

function expectNoDuplicateMembers(harness: ReturnType<typeof createPersistenceHarness>) {
  const ids = harness
    .states()
    .flatMap((state) => state.snapshot?.membership.map((member) => member.observationId) ?? []);
  expect(new Set(ids).size).toBe(ids.length);
}

function expectPersistedOracle(
  harness: ReturnType<typeof createPersistenceHarness>,
  result: ReturnType<typeof buildCatalogMergeCandidatesFromObservations>,
) {
  const snapshots = harness
    .states()
    .map((state) => ({ candidateId: state.id, snapshot: state.snapshot }))
    .sort((left, right) => left.candidateId!.localeCompare(right.candidateId!));
  expect(withoutTimestamps(snapshots)).toEqual(withoutTimestamps(result.candidates));
}

function timeSpiralMappings(): ProviderScopeMappingRow[] {
  return ["mtgjson", "scryfall"].map((provider) => ({
    ...acceptedScopeMapping(),
    mapping_id: `map_${provider}_tsp`,
    scope_record_id: "scope_time_spiral",
    provider_key: provider,
    unit_key: `${provider}:mtg:single-card:reference-data`,
    set_id: provider === "mtgjson" ? "TSP" : "tsp",
    set_name: "Time Spiral",
  }));
}

async function timeSpiralRows() {
  const rows = await Promise.all(
    ["mtgjson", "scryfall"].map(async (provider) => {
      const versions = await staticCatalogProviderIntegrationProfileVersions.listProfileVersions(provider);
      const version = versions.find(
        (item) => catalogProviderProfileVersionIngestionUnitKey(item) === `${provider}:mtg:single-card:reference-data`,
      );
      if (!version) throw new Error(`Missing ${provider} card-print profile fixture`);
      const normalized: SourceObservationMagicCardPrintNormalized = {
        kind: "magic-card-print",
        tcg: "magic",
        languageCode: "en",
        name: "Fury Sliver",
        cardNumber: "157",
        setCode: provider === "mtgjson" ? "TSP" : "tsp",
        setName: "Time Spiral",
        expansionName: "Time Spiral",
        setId: provider === "mtgjson" ? null : "c1d109bc-ffd8-428f-8d7d-3f8d7e648046",
        oracleId: "44623693-51d6-49ad-8cd7-140505caf02f",
        rarity: provider === "mtgjson" ? "Uncommon" : "Rare",
        illustrator: "Paolo Parente",
        releaseDate: "2006-10-06",
        releaseYear: 2006,
        cardVariantKey: "standard",
        cardVariantLabel: "Standard",
        imageUrls: [],
        mergeIdentity: {
          tcg: "magic",
          productLineName: "Magic: The Gathering",
          setName: "Time Spiral",
          printedProductName: "Fury Sliver",
          collectorNumber: "157",
          languageCode: "en",
          productForm: "magic-card-print",
        },
      };
      return {
        ...observationRow(`obs_${provider}_tsp_157`, `card:${provider}-157`),
        sync_run_id: "job_time_spiral_run_1",
        provider_key: provider,
        source_profile_key: version.profileKey,
        source_profile_version: version.profileVersion,
        normalized,
      };
    }),
  );
  return { mtgjson: rows[0]!, scryfall: rows[1]! };
}

function observationRow(observationId: string, externalKey: string): SourceObservationListRow {
  return {
    observation_id: observationId,
    sync_run_id: "job_sync_1",
    provider_key: "tcgdex",
    external_key: externalKey,
    source_url: `https://provider.example/${externalKey}`,
    language_code: "en",
    source_record_hash: `${observationId}-hash`,
    source_updated_at: null,
    observed_at: "2026-06-24T11:59:00.000Z",
    source_profile_key: "pokemon-tcg",
    source_profile_version: "2026.06.03",
    source_mapping_fingerprint: "tcgdex-mapping",
    normalized: normalizedObservation({
      name: "Charizard ex",
      cardNumber: "54",
      setId: "sv2",
      setName: "Paldea Evolved",
      expansionId: "sv2",
      expansionName: "Paldea Evolved",
    }),
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: "2026-06-24T11:59:00.000Z",
  };
}
