import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { ProviderScopeMappingRow } from "../../provider-scope-mapping/read-model/queries";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidateReviewSnapshot,
} from "../domain/catalog-merge-candidate";
import { getSourceObservationDetail } from "../read-model/queries";
import { asked, others } from "./bulk-review-jobs-native-runner-parity.test-support";
import { unitKeyForCatalogProviderProfileVersion } from "./governance/catalog-integration-impact-analysis";
import { buildCatalogMergeCandidatesFromObservations } from "./promotion/catalog-merge-candidate-matcher";
import { AT, type Bench, type Identity } from "./promotion-jobs-native-runner-parity.test-support";
import { catalogMergeCandidateStreamId } from "./source-observation-stream-identity";
import { tcgdexPokemonCardSourceObservationMappingContract } from "./tcgdex-executable-mapping-contract";

/** Scopes with Merge Candidates of their own, and the jobs that promote them, on the incumbent's side. */
export function scenesOf({
  inc,
  store,
  services,
  labels,
  version,
  project,
}: Pick<Bench, "inc" | "store" | "services" | "labels" | "version" | "project">) {
  const merging = createAggregateCommandHandler({
    eventStore: store,
    codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
    initialState: () => initialCatalogMergeCandidateState,
    evolve: evolveCatalogMergeCandidate,
    decide: decideCatalogMergeCandidate,
  });
  const onCandidate = async (id: string, ...commands: CatalogMergeCandidateCommand[]) => {
    const streamId = catalogMergeCandidateStreamId(id);
    for (const command of commands) await merging.commandHandler({ streamId, command, context: others });
    return (await merging.repository.load(streamId)).state;
  };
  // Each case has a scope of its own, so that its job is over its own candidates.
  let scope = "";
  const scene = async (tag: string) => {
    scope = "scope_" + tag;
    await inc.query(
      `INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name)
      VALUES ($1,'pokemon','expansion','expansion',$2,$1,$1)`,
      [scope, "ref_" + scope],
    );
  };
  const rowsOf = async (ids: readonly string[]) =>
    Promise.all(ids.map(async (id) => (await getSourceObservationDetail(inc, id))!));
  const created = async (label: string, id: string, snapshot: CatalogMergeCandidateReviewSnapshot) => {
    await onCandidate(id, { type: "CreateCatalogMergeCandidate", candidateId: id, snapshot, createdAt: AT });
    labels.set(id, label);
    return id;
  };
  /** The candidate the matcher makes of these observations. */
  const matched = async (
    label: string,
    ids: readonly string[],
    change: (snapshot: CatalogMergeCandidateReviewSnapshot) => CatalogMergeCandidateReviewSnapshot = (same) => same,
    identity: Identity = tcgdexPokemonCardSourceObservationMappingContract,
  ) => {
    const rows = await rowsOf(ids);
    const profile = await version(identity);
    const unitKey = unitKeyForCatalogProviderProfileVersion(profile);
    const normalized = rows[0]!.normalized as Readonly<Record<string, unknown>>;
    const mapping = {
      mapping_id: "map_" + scope,
      scope_record_id: scope,
      provider_key: profile.providerKey,
      unit_key: unitKey,
      product_line_id: null,
      series_id: null,
      set_id: null,
      set_name: String(normalized.expansionName ?? normalized.setName),
      language_coordinates: null,
      confidence: "exact",
      review_status: "accepted",
      provenance: {},
      evidence: {},
      last_actor: null,
      last_reason: null,
      policy_version: "synthetic",
      proposed_at: AT,
      reviewed_at: AT,
      updated_at: AT,
    } as unknown as ProviderScopeMappingRow;
    const { candidates, exclusions } = buildCatalogMergeCandidatesFromObservations(rows, {
      addedAt: AT,
      acceptedScopeMappings: [mapping],
      providerUnitKeyByObservationId: Object.fromEntries(rows.map((row) => [row.observation_id, unitKey])),
    });
    if (exclusions.length > 0 || candidates.length !== 1) throw new Error("the matcher made no single candidate");
    return created(label, candidates[0]!.candidateId, change(candidates[0]!.snapshot));
  };
  const idOf = (label: string) => [...labels].filter(([, said]) => said === label).at(-1)![0];
  /** A job over the candidates of the case. */
  const submit = async (by = services) => {
    await project();
    const { jobId } = await by.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId: scope,
      reason: null,
      context: asked,
    });
    return jobId;
  };

  return { merging, onCandidate, scene, scope: () => scope, rowsOf, created, matched, idOf, submit };
}
