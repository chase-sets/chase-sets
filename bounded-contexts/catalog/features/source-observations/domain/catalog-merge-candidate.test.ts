import { describe, expect, it } from "vitest";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateObservationMember,
  type CatalogMergeCandidateReviewSnapshot,
} from "./catalog-merge-candidate";

describe("Catalog Merge Candidate domain", () => {
  it("creates one reviewable candidate from multiple provider observations", () => {
    const event = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId: "cand_pokemon_en_base1_043_standard",
      snapshot: candidateSnapshot(),
      createdAt: "2026-06-24T10:00:00.000Z",
    })[0];

    expect(event).toMatchObject({
      type: "catalog.merge-candidate.created",
      data: {
        candidateId: "cand_pokemon_en_base1_043_standard",
        status: "ready",
        snapshot: {
          identity: {
            scopeRecordId: "scope_base_set",
            collectorNumber: "43",
            languageCode: "en",
          },
          membership: [
            { observationId: "obs_tcgplayer_base1_43", providerKey: "tcgplayer" },
            { observationId: "obs_tcgdex_base1_43", providerKey: "tcgdex" },
          ].sort((left, right) => left.observationId.localeCompare(right.observationId)),
        },
      },
    });

    const state = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, event);
    expect(state.status).toBe("ready");
    expect(state.snapshot?.membership).toHaveLength(2);
    expect(state.snapshot?.proposedExternalCatalogItemReferences).toEqual([
      { providerKey: "tcgdex", externalKey: "base1-43" },
      { providerKey: "tcgplayer", externalKey: "product:42382" },
    ]);
    expect(state.snapshot?.fieldProvenance).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldPath: "catalogItem.name",
          observationId: "obs_tcgdex_base1_43",
          providerKey: "tcgdex",
        }),
      ]),
    );
  });

  it("refreshes a candidate with conflicts without losing replayable provenance", () => {
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId: "cand_pokemon_en_base1_043_standard",
      snapshot: candidateSnapshot(),
      createdAt: "2026-06-24T10:00:00.000Z",
    })[0];
    const state = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);

    const refreshed = decideCatalogMergeCandidate(state, {
      type: "RefreshCatalogMergeCandidate",
      refreshedAt: "2026-06-24T10:05:00.000Z",
      snapshot: candidateSnapshot({
        proposedCatalogItemFacts: {
          name: "Abra",
          expansionName: "Base Set",
          rarity: "Uncommon",
        },
        conflicts: [
          {
            code: "rarity-mismatch",
            severity: "blocking",
            message: "Provider observations disagree about rarity.",
            fieldPath: "catalogItem.rarity",
            observationIds: ["obs_tcgdex_base1_43", "obs_tcgplayer_base1_43"],
            existingValue: null,
            proposedValue: "Uncommon",
          },
        ],
        fieldProvenance: [
          ...candidateSnapshot().fieldProvenance,
          {
            fieldPath: "catalogItem.rarity",
            value: "Uncommon",
            observationId: "obs_tcgplayer_base1_43",
            providerKey: "tcgplayer",
            sourceProfileKey: "tcgplayer-pokemon-card",
            sourceProfileVersion: "2026.06.24",
            confidence: "candidate",
            evidence: { sourceField: "rarity" },
          },
        ],
      }),
    })[0];

    const refreshedState = evolveCatalogMergeCandidate(state, refreshed);
    expect(refreshed).toMatchObject({
      type: "catalog.merge-candidate.refreshed",
      data: {
        status: "has-conflicts",
      },
    });
    expect(refreshedState.status).toBe("has-conflicts");
    expect(refreshedState.snapshot?.conflicts).toEqual([
      expect.objectContaining({
        code: "rarity-mismatch",
        observationIds: ["obs_tcgdex_base1_43", "obs_tcgplayer_base1_43"],
      }),
    ]);
    expect(refreshedState.snapshot?.fieldProvenance).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldPath: "catalogItem.rarity",
          observationId: "obs_tcgplayer_base1_43",
        }),
      ]),
    );
  });

  it("marks a candidate stale when source evidence changes underneath it", () => {
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId: "cand_pokemon_en_base1_043_standard",
      snapshot: candidateSnapshot(),
      createdAt: "2026-06-24T10:00:00.000Z",
    })[0];
    const state = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);

    const stale = decideCatalogMergeCandidate(state, {
      type: "MarkCatalogMergeCandidateStale",
      staleAt: "2026-06-24T10:07:00.000Z",
      reason: "Source Observation obs_tcgplayer_base1_43 was refreshed.",
      triggeredByObservationIds: ["obs_tcgplayer_base1_43"],
    })[0];

    expect(stale).toMatchObject({
      type: "catalog.merge-candidate.marked-stale",
      data: {
        reason: "Source Observation obs_tcgplayer_base1_43 was refreshed.",
        triggeredByObservationIds: ["obs_tcgplayer_base1_43"],
      },
    });
    expect(evolveCatalogMergeCandidate(state, stale)).toMatchObject({
      status: "stale",
      statusReason: "Source Observation obs_tcgplayer_base1_43 was refreshed.",
      staleAt: "2026-06-24T10:07:00.000Z",
    });
  });

  it("supersedes an unreviewed candidate by releasing its members to named successors, and refuses misuse", () => {
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId: "cand_pokemon_en_base1_043_standard",
      snapshot: candidateSnapshot(),
      createdAt: "2026-06-24T10:00:00.000Z",
    })[0];
    const state = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);
    const supersede = (successorCandidateIds: readonly string[]) => ({
      type: "SupersedeCatalogMergeCandidate" as const,
      successorCandidateIds,
      supersededAt: "2026-12-16T10:00:00.000Z",
    });

    const superseded = decideCatalogMergeCandidate(state, supersede(["cand_b", "cand_a", "cand_b"]))[0]!;
    expect(superseded).toEqual({
      type: "catalog.merge-candidate.superseded",
      data: {
        candidateId: "cand_pokemon_en_base1_043_standard",
        successorCandidateIds: ["cand_a", "cand_b"],
        releasedObservationIds: ["obs_tcgdex_base1_43", "obs_tcgplayer_base1_43"],
        reason: "Superseded after a repeat import re-keyed its Source Observations into cand_a, cand_b.",
        supersededAt: "2026-12-16T10:00:00.000Z",
      },
    });
    const supersededState = evolveCatalogMergeCandidate(state, superseded);
    expect(supersededState).toMatchObject({
      status: "stale",
      statusReason: superseded.data.reason,
      staleAt: "2026-12-16T10:00:00.000Z",
      snapshot: { identity: state.snapshot!.identity, membership: [] },
    });

    expect(() => decideCatalogMergeCandidate(supersededState, supersede(["cand_a"]))).toThrow(
      "Catalog Merge Candidate has no Source Observations to release.",
    );
    expect(() => decideCatalogMergeCandidate(state, supersede([]))).toThrow("at least one successor");
    expect(() => decideCatalogMergeCandidate(state, supersede([state.id!]))).toThrow("cannot supersede itself");
    const ignored = decideCatalogMergeCandidate(state, {
      type: "IgnoreCatalogMergeCandidate",
      reason: "Not one card.",
      actor: { userId: "usr_reviewer", accountId: "acc_catalog" },
      ignoredAt: "2026-12-16T09:00:00.000Z",
    })[0]!;
    expect(() =>
      decideCatalogMergeCandidate(evolveCatalogMergeCandidate(state, ignored), supersede(["cand_a"])),
    ).toThrow("Terminal Catalog Merge Candidates cannot be changed.");
  });

  it("removes one observation from candidate membership without deleting the observation", () => {
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId: "cand_pokemon_en_base1_043_standard",
      snapshot: candidateSnapshot(),
      createdAt: "2026-06-24T10:00:00.000Z",
    })[0];
    const state = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);

    const removed = decideCatalogMergeCandidate(state, {
      type: "RemoveObservationFromCatalogMergeCandidate",
      observationId: "obs_tcgplayer_base1_43",
      reason: "Different variant.",
      removedAt: "2026-06-24T10:10:00.000Z",
    })[0];
    const updated = evolveCatalogMergeCandidate(state, removed);

    expect(removed).toMatchObject({
      type: "catalog.merge-candidate.observation-removed",
      data: {
        observationId: "obs_tcgplayer_base1_43",
        reason: "Different variant.",
      },
    });
    expect(updated.snapshot?.membership).toEqual([expect.objectContaining({ observationId: "obs_tcgdex_base1_43" })]);
    expect(updated).toMatchObject({
      status: "stale",
      statusReason: "Source Observation membership changed: Different variant.",
      staleAt: "2026-06-24T10:10:00.000Z",
    });
  });

  it("adds a new observation member and marks the candidate stale until refreshed", () => {
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId: "cand_pokemon_en_base1_043_standard",
      snapshot: candidateSnapshot({
        membership: [observationMember("obs_tcgdex_base1_43", "tcgdex", "base1-43")],
      }),
      createdAt: "2026-06-24T10:00:00.000Z",
    })[0];
    const state = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);

    const added = decideCatalogMergeCandidate(state, {
      type: "AddObservationToCatalogMergeCandidate",
      member: observationMember("obs_tcgplayer_base1_43", "tcgplayer", "product:42382"),
      updatedAt: "2026-06-24T10:12:00.000Z",
    })[0];
    const updated = evolveCatalogMergeCandidate(state, added);

    expect(updated).toMatchObject({
      status: "stale",
      statusReason: "Source Observation membership changed; refresh candidate before review.",
      staleAt: "2026-06-24T10:12:00.000Z",
    });
    expect(updated.snapshot?.membership.map((member) => member.observationId)).toEqual([
      "obs_tcgdex_base1_43",
      "obs_tcgplayer_base1_43",
    ]);
  });

  it("promotes a conflict-free candidate as accepted for promotion planning with audit metadata", () => {
    const state = createdCandidateState();

    const promoted = decideCatalogMergeCandidate(state, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Reviewed matching provider evidence.",
      actor: reviewActor(),
      promotedAt: "2026-06-24T10:20:00.000Z",
    })[0];
    const updated = evolveCatalogMergeCandidate(state, promoted);

    expect(promoted).toMatchObject({
      type: "catalog.merge-candidate.promoted",
      data: {
        audit: {
          action: "promote",
          actor: { userId: "usr_catalog_manager", accountId: "acc_ops" },
          reason: "Reviewed matching provider evidence.",
          beforeIdentity: candidateSnapshot().identity,
          afterIdentity: candidateSnapshot().identity,
          membershipChanges: { addedObservationIds: [], removedObservationIds: [] },
        },
      },
    });
    expect(updated).toMatchObject({
      status: "promoted",
      statusReason: "Candidate accepted for Catalog promotion planning: Reviewed matching provider evidence.",
    });
  });

  it("requires blocking conflict resolutions before promotion", () => {
    const state = createdCandidateState(
      candidateSnapshot({
        conflicts: [
          {
            code: "rarity-mismatch",
            severity: "blocking",
            message: "Provider observations disagree about rarity.",
            fieldPath: "catalogItem.rarity",
            observationIds: ["obs_tcgdex_base1_43", "obs_tcgplayer_base1_43"],
            existingValue: null,
            proposedValue: "Uncommon",
          },
        ],
      }),
    );

    expect(() =>
      decideCatalogMergeCandidate(state, {
        type: "PromoteCatalogMergeCandidate",
        reason: "Looks right.",
        actor: reviewActor(),
        promotedAt: "2026-06-24T10:20:00.000Z",
      }),
    ).toThrow("Blocking Catalog Merge Candidate conflicts require review resolutions before promotion.");

    const promoted = decideCatalogMergeCandidate(state, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Rarity verified from TCGdex.",
      actor: reviewActor(),
      promotedAt: "2026-06-24T10:21:00.000Z",
      conflictResolutions: [
        {
          conflictCode: "rarity-mismatch",
          fieldPath: "catalogItem.rarity",
          chosenValue: "Common",
          reason: "TCGdex profile has higher field authority for Pokemon rarity.",
          observationIds: ["obs_tcgdex_base1_43"],
        },
      ],
    })[0];

    expect(promoted).toMatchObject({
      data: {
        audit: {
          conflictResolutions: [
            expect.objectContaining({
              conflictCode: "rarity-mismatch",
              chosenValue: "Common",
            }),
          ],
        },
      },
    });
  });

  it("splits one candidate into two review objects while preserving Source Observation membership", () => {
    const state = createdCandidateState();
    const remainingSnapshot = candidateSnapshot({
      membership: [observationMember("obs_tcgdex_base1_43", "tcgdex", "base1-43")],
      proposedExternalCatalogItemReferences: [{ providerKey: "tcgdex", externalKey: "base1-43" }],
      proposedExternalProductReferences: [],
    });
    const splitSnapshot = candidateSnapshot({
      identityFingerprint: "sha256:pokemon:en:base1:43:tcgplayer",
      membership: [observationMember("obs_tcgplayer_base1_43", "tcgplayer", "product:42382")],
      proposedExternalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:42382" }],
      proposedExternalProductReferences: [
        {
          providerKey: "tcgplayer",
          externalKey: "sku:114090",
          selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near_mint" }],
          reviewEvidence: { providerVariantName: "Near Mint" },
        },
      ],
    });

    const split = decideCatalogMergeCandidate(state, {
      type: "SplitCatalogMergeCandidate",
      remainingSnapshot,
      splitCandidateId: "cand_pokemon_en_base1_043_tcgplayer",
      splitSnapshot,
      reason: "TCGplayer row describes a separate sellable variant.",
      actor: reviewActor(),
      splitAt: "2026-06-24T10:30:00.000Z",
    })[0];
    const updated = evolveCatalogMergeCandidate(state, split);

    expect(split).toMatchObject({
      type: "catalog.merge-candidate.split",
      data: {
        splitCandidateId: "cand_pokemon_en_base1_043_tcgplayer",
        audit: {
          action: "split",
          membershipChanges: {
            removedObservationIds: ["obs_tcgplayer_base1_43"],
          },
        },
      },
    });
    expect(updated.snapshot?.membership.map((member) => member.observationId)).toEqual(["obs_tcgdex_base1_43"]);
    expect(
      (split as { data: { splitSnapshot: CatalogMergeCandidateReviewSnapshot } }).data.splitSnapshot.membership,
    ).toEqual([expect.objectContaining({ observationId: "obs_tcgplayer_base1_43" })]);
  });

  it("updates candidate field choices while preserving canonical identity and provenance", () => {
    const state = createdCandidateState();
    const snapshot = candidateSnapshot({
      proposedCatalogItemFacts: {
        ...candidateSnapshot().proposedCatalogItemFacts,
        name: "Abra - corrected",
      },
      fieldProvenance: [
        ...candidateSnapshot().fieldProvenance,
        {
          fieldPath: "catalogItem.name",
          value: "Abra - corrected",
          observationId: "obs_tcgplayer_base1_43",
          providerKey: "tcgplayer",
          sourceProfileKey: "tcgplayer-pokemon-card",
          sourceProfileVersion: "2026.06.24",
          confidence: "manual",
          evidence: { operatorCorrection: true },
        },
      ],
    });

    const event = decideCatalogMergeCandidate(state, {
      type: "UpdateCatalogMergeCandidate",
      snapshot,
      reason: "Operator corrected provider display text before promotion.",
      actor: reviewActor(),
      updatedAt: "2026-06-24T10:40:00.000Z",
    })[0];
    const updated = evolveCatalogMergeCandidate(state, event);

    expect(event).toMatchObject({
      type: "catalog.merge-candidate.updated",
      data: {
        audit: {
          action: "update",
          beforeIdentity: { scopeRecordId: "scope_base_set" },
          afterIdentity: { scopeRecordId: "scope_base_set" },
        },
      },
    });
    expect(updated.snapshot?.fieldProvenance).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          confidence: "manual",
          evidence: { operatorCorrection: true },
        }),
      ]),
    );
  });

  it("ignores and defers candidates without deleting provider evidence", () => {
    const state = createdCandidateState();

    const ignored = decideCatalogMergeCandidate(state, {
      type: "IgnoreCatalogMergeCandidate",
      reason: "Provider grouping is not a Catalog Item.",
      actor: reviewActor(),
      ignoredAt: "2026-06-24T10:45:00.000Z",
    })[0];
    expect(evolveCatalogMergeCandidate(state, ignored)).toMatchObject({
      status: "rejected",
      statusReason: "Candidate ignored: Provider grouping is not a Catalog Item.",
      snapshot: expect.objectContaining({
        membership: expect.arrayContaining([expect.objectContaining({ observationId: "obs_tcgdex_base1_43" })]),
      }),
    });

    const deferred = decideCatalogMergeCandidate(state, {
      type: "DeferCatalogMergeCandidate",
      reason: "Waiting for provider SKU evidence.",
      actor: reviewActor(),
      deferredAt: "2026-06-24T10:50:00.000Z",
    })[0];
    expect(evolveCatalogMergeCandidate(state, deferred)).toMatchObject({
      status: "deferred",
      statusReason: "Waiting for provider SKU evidence.",
      snapshot: expect.objectContaining({
        membership: expect.arrayContaining([expect.objectContaining({ observationId: "obs_tcgplayer_base1_43" })]),
      }),
    });
  });
});

describe("Catalog Merge Candidate application checkpoints", () => {
  it("binds one immutable plan to an approval, then records exactly that plan as applied", () => {
    const approved = approvedCandidateState();
    expect(approved).toMatchObject({ status: "promoted", promotionPlan: null, promotionApplication: null });

    const planned = decideCatalogMergeCandidate(approved, {
      type: "PlanCatalogMergeCandidatePromotion",
      plan: promotionPlan(),
      plannedAt: "2026-06-24T11:00:00.000Z",
    });
    expect(planned).toEqual([
      {
        type: "catalog.merge-candidate.promotion-planned",
        data: {
          candidateId: "cand_pokemon_en_base1_043_standard",
          plan: promotionPlan(),
          plannedAt: "2026-06-24T11:00:00.000Z",
        },
      },
    ]);
    const withPlan = evolveCatalogMergeCandidate(approved, planned[0]!);
    expect(withPlan).toMatchObject({ status: "promoted", promotionPlan: promotionPlan(), promotionApplication: null });

    const applied = decideCatalogMergeCandidate(withPlan, {
      type: "RecordCatalogMergeCandidatePromotionApplied",
      application: application(),
      appliedAt: "2026-06-24T11:05:00.000Z",
    });
    expect(applied[0]).toEqual({
      type: "catalog.merge-candidate.promotion-applied",
      data: {
        candidateId: "cand_pokemon_en_base1_043_standard",
        ...application(),
        appliedAt: "2026-06-24T11:05:00.000Z",
      },
    });
    const completed = evolveCatalogMergeCandidate(withPlan, applied[0]!);
    expect(completed).toMatchObject({ status: "promoted", promotionApplication: application() });

    expect(() =>
      decideCatalogMergeCandidate(completed, {
        type: "RecordCatalogMergeCandidatePromotionApplied",
        application: application(),
        appliedAt: "2026-06-24T11:06:00.000Z",
      }),
    ).toThrow("Catalog Merge Candidate application is already recorded.");
  });

  it("refuses plans before approval, a second competing plan, and plans that do not bind the approved snapshot", () => {
    expect(() =>
      decideCatalogMergeCandidate(createdCandidateState(), {
        type: "PlanCatalogMergeCandidatePromotion",
        plan: promotionPlan(),
        plannedAt: "2026-06-24T11:00:00.000Z",
      }),
    ).toThrow("Only approved Catalog Merge Candidates can be applied.");

    const approved = approvedCandidateState();
    expect(() =>
      decideCatalogMergeCandidate(approved, {
        type: "PlanCatalogMergeCandidatePromotion",
        plan: { ...promotionPlan(), identityFingerprint: "sha256:other" },
        plannedAt: "2026-06-24T11:00:00.000Z",
      }),
    ).toThrow("Catalog Merge Candidate application plan must bind the approved snapshot.");
    for (const plan of [
      { ...promotionPlan(), mode: "create" as const, targetBaseline: { streamVersion: 3, status: "draft" } },
      { ...promotionPlan(), mode: "refresh" as const, targetBaseline: { streamVersion: 0, status: null } },
      { ...promotionPlan(), commands: [] },
      { ...promotionPlan(), approvalVersion: 0 },
    ]) {
      expect(() =>
        decideCatalogMergeCandidate(approved, {
          type: "PlanCatalogMergeCandidatePromotion",
          plan,
          plannedAt: "2026-06-24T11:00:00.000Z",
        }),
      ).toThrow();
    }
    for (const planFingerprint of ["synthetic-invalid-fingerprint", `sha256:${"A".repeat(64)}`, "sha256:short"]) {
      expect(() =>
        decideCatalogMergeCandidate(approved, {
          type: "PlanCatalogMergeCandidatePromotion",
          plan: { ...promotionPlan(), planFingerprint },
          plannedAt: "2026-06-24T11:00:00.000Z",
        }),
      ).toThrow("Application plan fingerprint is invalid.");
    }

    const withPlan = evolveCatalogMergeCandidate(
      approved,
      decideCatalogMergeCandidate(approved, {
        type: "PlanCatalogMergeCandidatePromotion",
        plan: promotionPlan(),
        plannedAt: "2026-06-24T11:00:00.000Z",
      })[0]!,
    );
    expect(() =>
      decideCatalogMergeCandidate(withPlan, {
        type: "PlanCatalogMergeCandidatePromotion",
        plan: { ...promotionPlan(), jobId: "job_competing" },
        plannedAt: "2026-06-24T11:01:00.000Z",
      }),
    ).toThrow("Catalog Merge Candidate approval already has an application plan.");
  });

  it("records application only for the bound plan's target, mode, fingerprint and initiator", () => {
    const approved = approvedCandidateState();
    expect(() =>
      decideCatalogMergeCandidate(approved, {
        type: "RecordCatalogMergeCandidatePromotionApplied",
        application: application(),
        appliedAt: "2026-06-24T11:05:00.000Z",
      }),
    ).toThrow("Catalog Merge Candidate application requires a bound plan.");
    const withPlan = evolveCatalogMergeCandidate(
      approved,
      decideCatalogMergeCandidate(approved, {
        type: "PlanCatalogMergeCandidatePromotion",
        plan: promotionPlan(),
        plannedAt: "2026-06-24T11:00:00.000Z",
      })[0]!,
    );
    for (const mismatch of [
      { catalogItemId: "cat_other" },
      { appliedMode: "refresh" as const },
      { planFingerprint: "sha256:other" },
      { approvalVersion: 9 },
      { jobId: "job_later_catch_up" },
      { unitId: "cand_other" },
    ]) {
      expect(() =>
        decideCatalogMergeCandidate(withPlan, {
          type: "RecordCatalogMergeCandidatePromotionApplied",
          application: { ...application(), ...mismatch },
          appliedAt: "2026-06-24T11:05:00.000Z",
        }),
      ).toThrow("Catalog Merge Candidate application must complete its bound plan.");
    }
  });
});

function approvedCandidateState() {
  const state = createdCandidateState();
  const promoted = decideCatalogMergeCandidate(state, {
    type: "PromoteCatalogMergeCandidate",
    reason: "Approved for application.",
    actor: reviewActor(),
    promotedAt: "2026-06-24T10:30:00.000Z",
  })[0]!;
  return evolveCatalogMergeCandidate(state, promoted);
}

function promotionPlan() {
  const snapshot = candidateSnapshot();
  return {
    approvalVersion: 2,
    jobId: "job_scope_promotion",
    unitId: "cand_pokemon_en_base1_043_standard",
    catalogItemId: "cat_candidate_synthetic",
    mode: "create" as const,
    targetBaseline: { streamVersion: 0, status: null },
    identityFingerprint: snapshot.identityFingerprint,
    membership: snapshot.membership,
    profiles: [{ providerKey: "tcgdex", profileKey: "pokemon-tcg", profileVersion: "2026.06.24" }],
    catalogMapping: { blueprintId: "bp_synthetic", categoryId: "cat_synthetic", fields: [] },
    referenceRecordIds: {},
    assetPlan: null,
    commands: [{ type: "CreateCatalogItem", itemId: "cat_candidate_synthetic" }],
    planFingerprint: `sha256:${"a".repeat(64)}`,
  };
}

function application() {
  return {
    approvalVersion: 2,
    catalogItemId: "cat_candidate_synthetic",
    appliedMode: "create" as const,
    planFingerprint: `sha256:${"a".repeat(64)}`,
    jobId: "job_scope_promotion",
    unitId: "cand_pokemon_en_base1_043_standard",
  };
}

function createdCandidateState(snapshot = candidateSnapshot()) {
  const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
    type: "CreateCatalogMergeCandidate",
    candidateId: "cand_pokemon_en_base1_043_standard",
    snapshot,
    createdAt: "2026-06-24T10:00:00.000Z",
  })[0];
  return evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);
}

function reviewActor() {
  return {
    userId: "usr_catalog_manager",
    accountId: "acc_ops",
  };
}

function candidateSnapshot(
  overrides: Partial<CatalogMergeCandidateReviewSnapshot> = {},
): CatalogMergeCandidateReviewSnapshot {
  return {
    identityFingerprint: "sha256:pokemon:en:base1:43:standard",
    syncRunIds: ["job_sync_base1"],
    identity: {
      scopeRecordId: "scope_base_set",
      collectorNumber: "43",
      languageCode: "en",
      productForm: "single-card",
      variantKey: "standard",
      barcode: null,
    },
    membership: [
      observationMember("obs_tcgdex_base1_43", "tcgdex", "base1-43"),
      observationMember("obs_tcgplayer_base1_43", "tcgplayer", "product:42382"),
    ],
    matches: {
      catalogItemId: null,
      productIds: [],
    },
    proposedCatalogItemFacts: {
      name: "Abra",
      expansionName: "Base Set",
      collectorNumber: "43",
    },
    proposedExternalCatalogItemReferences: [
      { providerKey: "tcgdex", externalKey: "base1-43" },
      { providerKey: "tcgplayer", externalKey: "product:42382" },
    ],
    proposedExternalProductReferences: [
      {
        providerKey: "tcgplayer",
        externalKey: "sku:114090",
        selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near_mint" }],
        reviewEvidence: { providerVariantName: "Near Mint" },
      },
    ],
    conflicts: [],
    warnings: [
      {
        code: "image-source-differs",
        message: "Provider image URLs differ.",
        fieldPath: "catalogItem.imageUrls",
        observationIds: ["obs_tcgdex_base1_43", "obs_tcgplayer_base1_43"],
      },
    ],
    fieldProvenance: [
      {
        fieldPath: "catalogItem.name",
        value: "Abra",
        observationId: "obs_tcgdex_base1_43",
        providerKey: "tcgdex",
        sourceProfileKey: "pokemon-tcg",
        sourceProfileVersion: "2026.06.24",
        confidence: "exact",
        evidence: { sourceField: "name" },
      },
    ],
    promotionIntent: "create-catalog-item",
    ...overrides,
  };
}

function observationMember(
  observationId: string,
  providerKey: string,
  externalKey: string,
): CatalogMergeCandidateObservationMember {
  return {
    observationId,
    syncRunId: "job_sync_base1",
    providerKey,
    externalKey,
    sourceRecordHash: `${observationId}-hash`,
    sourceProfileKey: providerKey === "tcgdex" ? "pokemon-tcg" : "tcgplayer-pokemon-card",
    sourceProfileVersion: "2026.06.24",
    sourceMappingFingerprint: `${providerKey}-mapping`,
    observedAt: "2026-06-24T09:50:00.000Z",
    addedAt: "2026-06-24T10:00:00.000Z",
  };
}
