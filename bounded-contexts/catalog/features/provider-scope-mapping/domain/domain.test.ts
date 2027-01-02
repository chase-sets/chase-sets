import { describe, expect, it } from "vitest";
import { foldEvents } from "@chase-sets/event-core";
import {
  buildProviderScopeMappingCandidate,
  decideProviderScopeMapping,
  evolveProviderScopeMapping,
  initialProviderScopeMappingState,
  providerScopeMappingStreamId,
  type ProviderScopeMappingCommand,
  type ProviderScopeMappingEvent,
  type ProviderScopeMappingState,
} from "./domain";
import type { BuildProviderScopeMappingCandidateInput } from "./mapping";

function mappingCandidate(overrides: Partial<BuildProviderScopeMappingCandidateInput> = {}) {
  const base: BuildProviderScopeMappingCandidateInput = {
    scopeRecordId: "ref_expansion_paldean_fates",
    providerKey: "tcgdex",
    unitKey: "pokemon-card-import",
    coordinates: {
      productLineId: "pokemon",
      seriesId: "sv",
      setId: "sv4-5",
      setName: "Paldean Fates",
      language: {
        languageCode: "en",
        providerLanguageCode: "en",
        providerLocale: "en-US",
      },
    },
    confidence: "high",
    reviewStatus: "proposed",
    provenance: {
      source: "scope-registry-backfill",
      sourceId: "obs_scope_1",
      sourceProfileKey: "pokemon-tcg",
      sourceProfileVersion: "2026.07.03",
      mappingFingerprint: "fp-1",
    },
    evidence: { providerSetUrl: "https://example.test/sv4-5" },
  };

  const coordinates =
    overrides.disposition === "no-equivalent" && Object.keys(overrides.coordinates ?? {}).length === 0
      ? {}
      : {
          ...base.coordinates,
          ...overrides.coordinates,
          language: {
            ...base.coordinates.language,
            ...overrides.coordinates?.language,
          },
        };

  return buildProviderScopeMappingCandidate({
    ...base,
    ...overrides,
    coordinates,
    provenance: {
      ...base.provenance,
      ...overrides.provenance,
    },
  });
}

function apply(
  state: ProviderScopeMappingState,
  command: ProviderScopeMappingCommand,
): { state: ProviderScopeMappingState; events: readonly ProviderScopeMappingEvent[] } {
  const events = decideProviderScopeMapping(state, command);
  return { state: foldEvents(state, evolveProviderScopeMapping, events), events };
}

describe("Provider Scope Mapping identity", () => {
  it.each(["\uFEFFSynthetic Set", "  Synthetic Set  ", "", null, undefined])(
    "preserves the exact TCGplayer set-name coordinate %j while normalizing owned keys",
    (setName) => {
      const candidate = mappingCandidate({
        providerKey: " TCGplayer ",
        unitKey: " TCGplayer:MTG:single-card:source-observation-import ",
        coordinates: { setName, language: { languageCode: " EN " } },
      });
      expect(candidate.coordinates.setName).toBe(setName ?? null);
      expect(candidate.providerKey).toBe("tcgplayer");
      expect(candidate.unitKey).toBe("tcgplayer:mtg:single-card:source-observation-import");
      expect(candidate.coordinates.language.languageCode).toBe("en");
    },
  );

  it("retains non-TCGplayer coordinate normalization", () => {
    expect(mappingCandidate({ coordinates: { setName: "  Synthetic Set  " } }).coordinates.setName).toBe(
      "Synthetic Set",
    );
  });

  it("derives a stable stream id from scope record, provider, and unit", () => {
    const candidate = mappingCandidate();
    expect(providerScopeMappingStreamId(candidate)).toBe(`catalog.provider-scope-mapping-${candidate.mappingId}`);
  });
});

describe("Provider Scope Mapping lifecycle", () => {
  it("records and preserves a no-equivalent disposition without provider coordinates", () => {
    const candidate = mappingCandidate({
      coordinates: {},
      disposition: "no-equivalent",
      dispositionReason: "This OCG-only set is not represented by the English provider.",
    });
    const proposed = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate,
      actor: "usr_1",
    });
    const accepted = apply(proposed.state, { type: "AcceptProviderScopeMapping", actor: "usr_2" });
    expect(accepted.state).toMatchObject({
      disposition: "no-equivalent",
      dispositionReason: "This OCG-only set is not represented by the English provider.",
      reviewStatus: "accepted",
    });
    expect(() => mappingCandidate({ coordinates: {}, disposition: "no-equivalent" })).toThrow("requires a reason");
  });

  it("supports propose, accept, reject, auto-accept, and revoke states", () => {
    const proposed = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate(),
      actor: "usr_1",
    });
    const accepted = apply(proposed.state, {
      type: "AcceptProviderScopeMapping",
      actor: "usr_2",
      reason: "provider ids verified",
    });

    expect(proposed.state.reviewStatus).toBe("proposed");
    expect(accepted.state.reviewStatus).toBe("accepted");
    expect(accepted.state.coordinates?.setId).toBe("sv4-5");

    const rejected = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate({ coordinates: { setId: "wrong-set" } }),
      actor: "usr_1",
    });
    expect(
      apply(rejected.state, { type: "RejectProviderScopeMapping", actor: "usr_2", reason: "wrong scope" }).state
        .reviewStatus,
    ).toBe("rejected");

    const autoAccepted = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate({ reviewStatus: "auto-accepted", confidence: "exact" }),
      actor: "system",
    });
    expect(autoAccepted.state.reviewStatus).toBe("auto-accepted");
  });

  it("leaves a rejected or revoked mapping as it is when only waiting ones are accepted", () => {
    const accept = { type: "AcceptProviderScopeMapping", actor: "usr_3" } as const;
    const proposed = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate(),
      actor: "usr_1",
    }).state;
    const rejected = apply(proposed, { type: "RejectProviderScopeMapping", actor: "usr_2", reason: "wrong" }).state;
    const revoked = apply(apply(proposed, accept).state, {
      type: "RevokeProviderScopeMapping",
      actor: "usr_2",
      reason: "wrong",
    }).state;

    for (const decided of [rejected, revoked]) {
      expect(decideProviderScopeMapping(decided, { ...accept, waitingOnly: true })).toEqual([]);
      expect(apply(decided, accept).state.reviewStatus).toBe("accepted");
    }
    expect(apply(proposed, { ...accept, waitingOnly: true }).state.reviewStatus).toBe("accepted");
  });

  it("revokes an accepted mapping without losing provider coordinates or provenance", () => {
    const accepted = apply(
      apply(initialProviderScopeMappingState, {
        type: "ProposeProviderScopeMapping",
        candidate: mappingCandidate(),
        actor: "usr_1",
      }).state,
      { type: "AcceptProviderScopeMapping", actor: "usr_2" },
    );

    const revoked = apply(accepted.state, {
      type: "RevokeProviderScopeMapping",
      actor: "usr_3",
      reason: "provider set id was retired",
    });

    expect(revoked.state.reviewStatus).toBe("revoked");
    expect(revoked.state.coordinates?.setName).toBe("Paldean Fates");
    expect(revoked.state.provenance?.sourceId).toBe("obs_scope_1");
    expect(revoked.state.lastAudit).toEqual({
      actor: "usr_3",
      reason: "provider set id was retired",
      policyVersion: "provider-scope-mapping-v1",
    });
  });

  it("is idempotent when an identical mapping is re-proposed", () => {
    const candidate = mappingCandidate();
    const proposed = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate,
      actor: "usr_1",
    });

    expect(
      decideProviderScopeMapping(proposed.state, { type: "ProposeProviderScopeMapping", candidate, actor: "usr_1" }),
    ).toHaveLength(0);
  });

  it("is idempotent after persisted proposal objects are reloaded with different key order", () => {
    const candidate = mappingCandidate({ evidence: { nested: { first: 1, second: 2 }, ordered: ["first", "second"] } });
    const proposed = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate,
      actor: "usr_1",
    });
    const storedEvents: ProviderScopeMappingEvent[] = JSON.parse(
      JSON.stringify(proposed.events, (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).reverse())
          : value,
      ),
    );
    const reloaded = foldEvents(initialProviderScopeMappingState, evolveProviderScopeMapping, storedEvents);
    expect(reloaded).toEqual(proposed.state);
    expect(JSON.stringify(reloaded.coordinates)).not.toBe(JSON.stringify(candidate.coordinates));
    expect(JSON.stringify(reloaded.provenance)).not.toBe(JSON.stringify(candidate.provenance));
    expect(JSON.stringify(reloaded.evidence)).not.toBe(JSON.stringify(candidate.evidence));
    expect(
      decideProviderScopeMapping(reloaded, { type: "ProposeProviderScopeMapping", candidate, actor: "usr_1" }),
    ).toEqual([]);
  });

  it.each<Partial<BuildProviderScopeMappingCandidateInput>>([
    { coordinates: { setName: "Paldean Fates (updated label)" } },
    { coordinates: { language: { providerLocale: "en-GB" } } },
    { provenance: { source: "provider-scope-observation" } },
    { provenance: { source: "scope-registry-backfill", sourceProfileKey: "pokemon-tcg-sets" } },
    { provenance: { source: "scope-registry-backfill", sourceProfileVersion: "2026.07.04" } },
    { evidence: { nested: { first: 1, second: 3 }, ordered: ["first", "second"] } },
    { evidence: { nested: { first: 1, second: 2 }, ordered: ["second", "first"] } },
    { confidence: "candidate" },
    { reviewStatus: "auto-accepted" },
    { coordinates: {}, disposition: "no-equivalent", dispositionReason: "The provider lists no such set." },
  ])("refreshes a proposed mapping when its values change: %j", (overrides) => {
    const proposed = apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate({ evidence: { nested: { first: 1, second: 2 }, ordered: ["first", "second"] } }),
      actor: "usr_1",
    });
    const candidate = mappingCandidate({ evidence: proposed.state.evidence ?? {}, ...overrides });
    const refreshed = apply(proposed.state, { type: "ProposeProviderScopeMapping", candidate, actor: "usr_1" });
    expect(refreshed.events).toHaveLength(1);
    expect(refreshed.state).toMatchObject({
      coordinates: candidate.coordinates,
      provenance: candidate.provenance,
      evidence: candidate.evidence,
      confidence: candidate.confidence,
      reviewStatus: candidate.reviewStatus,
      disposition: candidate.disposition,
      dispositionReason: candidate.dispositionReason,
    });
  });

  it("does not propose a mapping again when only the observation it came from changed", () => {
    const observed = (observationHash: string, label = "Paldean Fates") =>
      mappingCandidate({
        provenance: {
          source: "provider-scope-observation",
          sourceId: observationHash,
          mappingFingerprint: observationHash,
        },
        evidence: { observationHash, label },
      });
    const propose = (state: ProviderScopeMappingState, candidate: ReturnType<typeof mappingCandidate>) =>
      apply(state, { type: "ProposeProviderScopeMapping", candidate, actor: "usr_1" });
    const proposed = propose(initialProviderScopeMappingState, observed("hash-1"));
    expect(propose(proposed.state, observed("hash-2")).events).toEqual([]);

    const renamed = propose(proposed.state, observed("hash-3", "Paldean Fates Set"));
    expect(renamed.events).toHaveLength(1);
    expect(renamed.state.evidence).toEqual({ observationHash: "hash-3", label: "Paldean Fates Set" });
  });

  it("does not downgrade or duplicate an accepted mapping when changed provider evidence is observed again", () => {
    const candidate = mappingCandidate();
    const accepted = apply(
      apply(initialProviderScopeMappingState, {
        type: "ProposeProviderScopeMapping",
        candidate,
        actor: "usr_1",
      }).state,
      { type: "AcceptProviderScopeMapping", actor: "usr_2" },
    );

    const replay = decideProviderScopeMapping(accepted.state, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate({
        coordinates: { setName: "Paldean Fates (updated label)" },
        provenance: { source: "scope-registry-backfill", sourceId: "obs_scope_2", mappingFingerprint: "fp-2" },
        evidence: { providerSetUrl: "https://example.test/sv4-5-v2" },
      }),
      actor: "system",
    });

    expect(replay).toHaveLength(0);
    expect(accepted.state.reviewStatus).toBe("accepted");
  });

  it("does not resurrect a rejected mapping when changed provider evidence is observed again", () => {
    const candidate = mappingCandidate();
    const rejected = apply(
      apply(initialProviderScopeMappingState, {
        type: "ProposeProviderScopeMapping",
        candidate,
        actor: "usr_1",
      }).state,
      { type: "RejectProviderScopeMapping", actor: "usr_2", reason: "wrong provider scope" },
    );

    const replay = decideProviderScopeMapping(rejected.state, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate({
        coordinates: { setName: "Paldean Fates (updated label)" },
        provenance: { source: "scope-registry-backfill", sourceId: "obs_scope_2", mappingFingerprint: "fp-2" },
        evidence: { providerSetUrl: "https://example.test/sv4-5-v2" },
      }),
      actor: "system",
    });

    expect(replay).toHaveLength(0);
    expect(rejected.state.reviewStatus).toBe("rejected");
  });
});

describe("an operator's own mapping", () => {
  const correct = (setName: string | null, accept = true, setId: string | null = null) =>
    ({
      type: "CorrectProviderScopeMapping",
      candidate: buildProviderScopeMappingCandidate({
        scopeRecordId: "ref_expansion_paldean_fates",
        providerKey: "tcgdex",
        unitKey: "pokemon-card-import",
        coordinates: { setId, setName },
        confidence: "manual",
        provenance: { source: "operator-manual-mapping" },
      }),
      actor: "usr_operator",
      accept,
    }) as const;
  const proposed = (reviewStatus: "proposed" | "auto-accepted" = "proposed") =>
    apply(initialProviderScopeMappingState, {
      type: "ProposeProviderScopeMapping",
      candidate: mappingCandidate({ reviewStatus }),
      actor: "system",
    }).state;
  const decided = {
    accepted: () => apply(proposed(), { type: "AcceptProviderScopeMapping", actor: "usr_1" }).state,
    "auto-accepted": () => proposed("auto-accepted"),
    rejected: () => apply(proposed(), { type: "RejectProviderScopeMapping", actor: "usr_1", reason: "wrong" }).state,
    revoked: () =>
      apply(proposed("auto-accepted"), { type: "RevokeProviderScopeMapping", actor: "usr_1", reason: "wrong" }).state,
  };

  it.each(Object.entries(decided))("replaces one that was %s and records who did it", (_status, state) => {
    const corrected = apply(state(), correct("SV: Paldean Fates"));
    expect(corrected.events.map((event) => event.type)).toEqual([
      "catalog.provider-scope-mapping.proposed",
      "catalog.provider-scope-mapping.accepted",
    ]);
    expect(corrected.events.map((event) => event.data.actor)).toEqual(["usr_operator", "usr_operator"]);
    expect(corrected.state).toMatchObject({
      reviewStatus: "accepted",
      coordinates: { setId: null, setName: "SV: Paldean Fates" },
    });
  });

  it.each(["accepted", "auto-accepted"] as const)("writes nothing when one %s already says the same", (status) => {
    expect(decideProviderScopeMapping(decided[status](), correct("Paldean Fates", true, "sv4-5"))).toEqual([]);
    expect(decideProviderScopeMapping(decided[status](), correct("Paldean Fates", false, "sv4-5"))).toEqual([]);
  });

  it.each(["accepted", "auto-accepted"] as const)("does not take one %s out of use for a mere proposal", (status) => {
    expect(() => decideProviderScopeMapping(decided[status](), correct("SV: Paldean Fates", false))).toThrow(
      "already accepted",
    );
  });

  it("accepts a revoked one again without proposing the same name twice, and can only propose it", () => {
    expect(apply(decided.revoked(), correct("Paldean Fates", true, "sv4-5")).events.map((event) => event.type)).toEqual(
      ["catalog.provider-scope-mapping.accepted"],
    );
    expect(apply(decided.revoked(), correct("SV: Paldean Fates", false)).state).toMatchObject({
      reviewStatus: "proposed",
      coordinates: { setName: "SV: Paldean Fates" },
    });
  });

  it.each(Object.entries(decided))(
    "asks for the half of a set that one %s has and the operator left out",
    (_status, state) => {
      expect(() => decideProviderScopeMapping(state(), correct("Paldean Fates"))).toThrow("set id 'sv4-5'");
      expect(() => decideProviderScopeMapping(state(), correct(null, true, "sv4-5"))).toThrow(
        "set name 'Paldean Fates'",
      );
      expect(apply(state(), correct("Paldean Fates", true, "sv4.5")).state.coordinates).toMatchObject({
        setId: "sv4.5",
        setName: "Paldean Fates",
      });
    },
  );

  it("keeps the product line and language, also of one that only waits for review", () => {
    for (const state of [proposed(), decided.accepted(), decided.revoked()])
      expect(apply(state, correct("SV: Paldean Fates")).state.coordinates).toMatchObject({
        productLineId: "pokemon",
        seriesId: null,
        language: { languageCode: "en" },
      });
  });

  it("refuses a Scope Record that is only proposed", () => {
    const command = correct("SV: Paldean Fates");
    const candidate = buildProviderScopeMappingCandidate({
      scopeRecordId: "proposed-scope-1",
      providerKey: "tcgdex",
      unitKey: "pokemon-card-import",
      coordinates: { setName: "SV: Paldean Fates" },
      confidence: "manual",
      provenance: { source: "operator-manual-mapping" },
    });
    expect(() => decideProviderScopeMapping(initialProviderScopeMappingState, { ...command, candidate })).toThrow(
      "only proposed",
    );
  });

  it("proposes and accepts a first one, and keeps a later provider refresh from changing it", () => {
    const first = apply(initialProviderScopeMappingState, correct("SV: Paldean Fates"));
    expect(first.events).toHaveLength(2);
    expect(
      decideProviderScopeMapping(first.state, {
        type: "ProposeProviderScopeMapping",
        candidate: mappingCandidate({ reviewStatus: "auto-accepted" }),
        actor: "system",
      }),
    ).toEqual([]);
  });
});
