import { expect, it } from "vitest";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { CatalogItemId, FieldId, ReferenceRecordId } from "../../../ids";
import type { JsonObject } from "@chase-sets/primitives/json";
import { buildCatalogAliasCandidate } from "../../alias-equivalence/domain/alias";
import { catalogAliasStreamId } from "../../alias-equivalence/domain/domain";
import type { CatalogItemCommand } from "../../catalog-items/domain/domain";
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
import { magicCandidate, magicObservation } from "../tests/magic-provider-role-fixture";
import tcgdexCard from "./__fixtures__/tcgdex/normal.json";
import {
  all,
  asked,
  configuration,
  drained,
  JOBS,
  moving,
  others,
  servicesOf,
  UNITS,
  until,
  WORKER,
  worked,
  type Answer,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { unitKeyForCatalogProviderProfileVersion } from "./governance/catalog-integration-impact-analysis";
import { catalogMergeCandidateTargetId } from "./promotion/catalog-merge-candidate-application";
import { buildCatalogMergeCandidatesFromObservations } from "./promotion/catalog-merge-candidate-matcher";
import { sourceObservationTargetId } from "./promotion/promotion-target-identity";
import { type CatalogProviderSourceObservationInput } from "./promotion/provider-source-observation-normalizer";
import {
  actor,
  AT,
  drawn,
  english,
  EVENTS,
  promoting,
  type Identity,
} from "./promotion-jobs-native-runner-parity.test-support";
import { scrydexLorcanaCardPrintSourceObservationMappingContract } from "./providers/scrydex/lorcana-executable-mapping-contract";
import { catalogMergeCandidateStreamId } from "./source-observation-stream-identity";
import { tcgdexPokemonCardSourceObservationMappingContract } from "./tcgdex-executable-mapping-contract";

const config = configuration();

it.skipIf(!config)(
  "promotes Merge Candidates natively with the incumbent's Items, references, plans, refusals, appended events, saved progress and results",
  async () => {
    if (!config) throw new Error("missing catalog bulk review jobs fixture");
    const receipts = await promoting(
      config,
      async ({
        native,
        control,
        terminals,
        inc,
        otherControl,
        otherTerminals,
        answers,
        ofNative,
        ofIncumbent,
        servicesUnder,
        services,
        picturing,
        studio,
        copy,
        plainly,
        project,
        store,
        version,
        keep,
        pokemon,
        lorcana,
        labels,
        interrupted,
        outcomes,
        note,
        start,
        probe,
        both,
        asleep,
        working,
        ended,
        hinder,
        unhinder,
        against,
        lapse,
        at,
        unitStates,
        incumbent,
        pictured,
        answer,
        tcgdex,
        promo,
        filed,
        withdraw,
        replace,
        restore,
        ask,
        reserve,
      }) => {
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
        /** An approval that no job gave. */
        const approve = async (candidateId: string) => {
          const { version } = await merging.repository.load(catalogMergeCandidateStreamId(candidateId));
          await services.sourceObservations.promoteCatalogMergeCandidate({
            candidateId,
            expectedVersion: version,
            reason: "Approved.",
            context: others,
          });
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
          change: (snapshot: CatalogMergeCandidateReviewSnapshot) => CatalogMergeCandidateReviewSnapshot = (same) =>
            same,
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
        /**
         * A candidate over one card. To refresh is what becomes of one whose card was promoted since;
         * to link is what was reviewed for a card that was promoted before. Gives the Item it is to have.
         */
        const arranged = async (
          mode: "create" | "refresh" | "link-existing",
          label: string,
          observationId: string,
          number: string,
        ) => {
          await pokemon(observationId, number);
          if (mode !== "link-existing") await matched(label, [observationId]);
          if (mode === "create") return catalogMergeCandidateTargetId(idOf(label));
          const { catalogItemId } = await services.sourceObservations.promoteObservation({
            observationId,
            context: others,
          });
          await project();
          if (mode === "link-existing")
            await matched(label, [observationId], (snapshot) => ({
              ...snapshot,
              promotionIntent: "link-existing-catalog-item",
            }));
          return catalogItemId;
        };
        const magic = async (label: string, ...observations: CatalogProviderSourceObservationInput[]) => {
          const ids = [];
          for (const observation of observations) ids.push(await keep(observation));
          const { candidateId, snapshot } = magicCandidate(await rowsOf(ids), scope);
          return created(label, candidateId, snapshot);
        };
        const pokemonUnit = unitKeyForCatalogProviderProfileVersion(
          await version(tcgdexPokemonCardSourceObservationMappingContract),
        );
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

        await scene("created");
        await matched("plain", [await pokemon("obs_plain", "10")]);
        await matched("other", [await pokemon("obs_other", "11")]);
        const first = await submit();
        await both("a-created", first);
        const again = await submit();
        await both("a-again", again);
        console.info("a: cards without a picture");

        await scene("lorcana");
        for (const [number, tcgplayer] of [
          [1, null],
          [2, 987654321],
        ] as const)
          await matched(
            "lorcana" + number,
            [await lorcana(number, tcgplayer)],
            undefined,
            scrydexLorcanaCardPrintSourceObservationMappingContract,
          );
        const cards = await submit();
        await both("b-lorcana", cards, { hashes: true });

        const same = (reference: string) => ({
          externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:synthetic-" + reference }],
        });
        await scene("existing");
        await arranged("refresh", "refreshed", "obs_refreshed", "20");
        await arranged("link-existing", "linked", "obs_linked", "21");
        await arranged("create", "approved", "obs_approved", "22");
        await approve(idOf("approved"));
        const lagging = await arranged("refresh", "lagging", "obs_lagging", "23");
        await matched("known", [await pokemon("obs_known", "24", same("obs_plain"))]);
        await matched("pair", [await pokemon("obs_pair_1", "25"), await pokemon("obs_pair_2", "25")]);
        const existing = await submit();
        await inc.query("DELETE FROM catalog_items WHERE catalog_item_id=$1", [lagging]);
        await both("c-existing", existing);
        console.info("c: Items that Catalog has");

        await scene("refused");
        const blocked = (snapshot: CatalogMergeCandidateReviewSnapshot): CatalogMergeCandidateReviewSnapshot => ({
          ...snapshot,
          conflicts: [
            {
              code: "rarity-mismatch",
              severity: "blocking",
              message: "Providers disagree on rarity.",
              fieldPath: "catalogItem.rarity",
              observationIds: snapshot.membership.map(({ observationId }) => observationId),
              existingValue: "Rare",
              proposedValue: "Common",
            },
          ],
        });
        await matched("conflicting", [await pokemon("obs_conflicting", "30")], blocked);
        await matched("turned", [await pokemon("obs_turned", "31")]);
        await matched("unretained", [await pokemon("obs_unretained", "32")], (snapshot) => ({
          ...snapshot,
          membership: snapshot.membership.map((member) => ({ ...member, observationId: "obs_nowhere" })),
        }));
        await matched("outdated", [await pokemon("obs_outdated", "33")], (snapshot) => ({
          ...snapshot,
          membership: snapshot.membership.map((member) => ({ ...member, sourceRecordHash: "sha256:another" })),
        }));
        await matched(
          "halfway",
          [await pokemon("obs_half_1", "34"), await pokemon("obs_half_2", "34")],
          (snapshot) => ({
            ...snapshot,
            membership: snapshot.membership.map((member, at) =>
              at ? { ...member, observationId: "obs_nowhere" } : member,
            ),
          }),
        );
        await matched("nameless", [await pokemon("obs_nameless", "35")], (snapshot) => ({
          ...snapshot,
          proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, name: null },
        }));
        await matched("numberless", [await pokemon("obs_numberless", "36")], (snapshot) => ({
          ...snapshot,
          proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, collectorNumber: null },
        }));
        await matched("begun", [await pokemon("obs_begun", "37")]);
        await services.items.commandHandler({
          streamId: "catalog.item-" + sourceObservationTargetId("obs_begun"),
          command: {
            type: "CreateCatalogItem",
            itemId: sourceObservationTargetId("obs_begun") as CatalogItemId,
            languageCode: "en",
            title: english("Begun"),
            subtitle: english(""),
            description: english(""),
          },
          context: others,
        });
        await matched("ambiguous", [
          await pokemon("obs_ambiguous", "38", {
            externalCatalogItemReferences: ["obs_plain", "obs_other"].flatMap(
              (id) => same(id).externalCatalogItemReferences,
            ),
          }),
        ]);
        await matched("deferred", [await pokemon("obs_deferred", "39")], blocked);
        await onCandidate(idOf("deferred"), {
          type: "DeferCatalogMergeCandidate",
          reason: "Later.",
          actor,
          deferredAt: AT,
        });
        await matched("ignored", [await pokemon("obs_ignored", "40")]);
        await onCandidate(idOf("ignored"), {
          type: "IgnoreCatalogMergeCandidate",
          reason: "Never.",
          actor,
          ignoredAt: AT,
        });
        const refused = await submit();
        const { snapshot: turning } = await onCandidate(idOf("turned"));
        await onCandidate(idOf("turned"), {
          type: "UpdateCatalogMergeCandidate",
          snapshot: blocked(turning!),
          reason: "They disagree.",
          actor,
          updatedAt: AT,
        });
        await inc.query(
          `UPDATE ${UNITS} SET unit_id='mrg_unknown',payload='{"candidateId":"mrg_unknown"}' WHERE job_id=$1 AND unit_id=$2`,
          [refused, idOf("nameless")],
        );
        labels.set("mrg_unknown", "unknown");
        await both("d-refused", refused);
        await scene("nameless");
        await matched("nameless", [await pokemon("obs_nameless_2", "41")], (snapshot) => ({
          ...snapshot,
          proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, name: null },
        }));
        await both("d-nameless", await submit());
        // The card itself is looked for too, and one Item of it is taken up.
        await scene("firsts");
        await arranged("refresh", "first", "obs_first", "42");
        const doubled = await arranged("refresh", "doubled", "obs_doubled", "43");
        await scene("twins");
        await matched("second", [await pokemon("obs_second", "42")]);
        await matched("third", [await pokemon("obs_third", "43")]);
        const twins = await submit();
        await inc.query(
          `INSERT INTO catalog_items SELECT (jsonb_populate_record(item,'{"catalog_item_id":"itm_twin"}')).* FROM catalog_items item
            WHERE catalog_item_id=$1`,
          [doubled],
        );
        await both("d-twins", twins);
        // Nothing is looked for while an index is missing that the search goes by.
        const INDEX = "catalog_promotion_item_reference_v1_idx";
        const indexed = (db: typeof native) => all(db, "SELECT pg_get_indexdef($1::regclass) AS made", [INDEX]);
        const definitions = [await indexed(native), await indexed(inc)];
        await scene("unindexed");
        await matched("unindexed", [await pokemon("obs_unindexed", "44")]);
        const unindexed = await submit();
        for (const db of [native, inc]) await db.query(`DROP INDEX ${INDEX}`);
        await both("d-unindexed", unindexed);
        for (const [i, db] of [native, inc].entries()) await db.query(String(definitions[i]![0]!.made));
        console.info("d: candidates that cannot be promoted");

        const deaths = {
          a: { after: "merge-candidate.promoted" },
          b: { after: "merge-candidate.promotion-planned" },
          c: { commands: 1 },
          d: { before: "merge-candidate.promotion-applied" },
          e: { after: "merge-candidate.promotion-applied" },
        } as const;
        const dying = (point: keyof typeof deaths) => interrupted(deaths[point]);

        for (const [at, mode] of (["create", "refresh", "link-existing"] as const).entries())
          for (const point of ["a", "b", "c", "d", "e"] as const) {
            // A link that is there already is not made again.
            if (mode === "link-existing" && point === "c") continue;
            const name = mode + "_" + point;
            await scene(name);
            await arranged(mode, "interrupted", "obs_" + name, `${at + 5}${"abcde".indexOf(point)}`);
            const interrupted = await submit();
            await dying(point).processNextBulkReviewJob({ claimOwnerId: WORKER, claimTtlMs: 120_000 });
            await both(`e-${mode}-${point}`, interrupted);
          }
        console.info("e: what the incumbent began and either finishes");

        // What a candidate's stream says of its promotion counts only as its own rules let it.
        const poisons = ["poisoned", "repeated", "misplaced", "reordered"] as const;
        for (const [at, poison] of poisons.entries()) {
          await scene(poison);
          const catalogItemId = await arranged("create", poison, "obs_" + poison, "8" + at);
          const candidateId = idOf(poison);
          await approve(candidateId);
          const job = await submit();
          const streamId = catalogMergeCandidateStreamId(candidateId);
          const { version } = await merging.repository.load(streamId);
          const { snapshot } = await onCandidate(candidateId);
          const ofJob = { jobId: job, unitId: candidateId, approvalVersion: version };
          const plan = {
            ...ofJob,
            catalogItemId,
            mode: "create",
            targetBaseline: { streamVersion: 0, status: null },
            identityFingerprint: snapshot!.identityFingerprint,
            membership: snapshot!.membership,
            profiles: [{ providerKey: "tcgdex", profileKey: "pokemon-tcg", profileVersion: "synthetic" }],
            catalogMapping: {},
            referenceRecordIds: {},
            assetPlan: null,
            commands: [{ type: "CreateCatalogItem", itemId: catalogItemId }],
            planFingerprint: "sha256:" + "a".repeat(64),
          };
          const planned = (retained: typeof plan, owner = candidateId) => ({
            eventType: "catalog.merge-candidate.promotion-planned",
            payload: { candidateId: owner, plan: retained, plannedAt: AT } as unknown as JsonObject,
          });
          const applied = ({ planFingerprint }: typeof plan, owner = candidateId) => ({
            eventType: "catalog.merge-candidate.promotion-applied",
            payload: {
              ...ofJob,
              candidateId: owner,
              catalogItemId,
              appliedMode: "create",
              planFingerprint,
              appliedAt: AT,
            },
          });
          const invalid = { ...plan, commands: [], planFingerprint: "synthetic-invalid-fingerprint" };
          const events = {
            poisoned: [planned(invalid), applied(invalid)],
            repeated: [planned(plan), applied(plan), applied(plan)],
            misplaced: [planned(plan, "mrg_other"), applied(plan, "mrg_other")],
            reordered: [applied(plan), planned(plan)],
          }[poison];
          await store.appendToStream({ streamId, expectedVersion: version, events, context: others });
          await both("f-" + poison, job);
        }
        // An Item that someone changed after its promotion was planned is left as they have it.
        await scene("edited");
        const edited = await arranged("refresh", "edited", "obs_edited", "84");
        const editing = await submit();
        await dying("b").processNextBulkReviewJob({ claimOwnerId: WORKER, claimTtlMs: 120_000 });
        await services.items.commandHandler({
          streamId: "catalog.item-" + edited,
          command: {
            type: "ReviseCatalogItemMetadata",
            languageCode: "en",
            title: english("Theirs"),
            subtitle: english(""),
            description: english(""),
          },
          context: others,
        });
        await both("f-edited", editing);
        console.info("f: histories a promotion does not go on from");

        // Promotions can be stopped by provider, by unit, for a game or as a whole.
        await scene("stopped");
        await arranged("create", "stopped", "obs_stopped", "90");
        for (const [tag, settings] of [
          ["provider", { CATALOG_INTEGRATION_PROMOTION_DISABLED: "tcgdex" }],
          ["unit", { CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED: pokemonUnit }],
          ["mode", { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only" }],
          ["game", { DEPLOYMENT_ENVIRONMENT: "production", CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "open" }],
          ["other", { CATALOG_INTEGRATION_PROMOTION_DISABLED: "scryfall" }],
        ] as const)
          await both("g-" + tag, await submit(), { settings });
        await scene("planned");
        await arranged("create", "planned", "obs_planned", "91");
        const halted = await submit();
        await dying("b").processNextBulkReviewJob({ claimOwnerId: WORKER, claimTtlMs: 120_000 });
        await both("g-planned", halted, { settings: { CATALOG_INTEGRATION_PROMOTION_DISABLED: "tcgdex" } });
        console.info("g: promotions that are stopped");

        await scene("contextless");
        await arranged("create", "contextless", "obs_contextless", "92");
        const contextless = await submit();
        await inc.query(`UPDATE ${JOBS} SET event_context=NULL WHERE job_id=$1`, [contextless]);
        await both("h-contextless", contextless);
        console.info("h: jobs that cannot be served");

        // What befalls a native worker, whose job then ends as an undisturbed one of the incumbent does.
        const steps = ["merge-candidate.promotion-planned", "merge-candidate.promotion-applied"] as const;
        for (const [number, step] of steps.entries()) {
          await scene("killed_" + number);
          await arranged("create", "killed", "obs_killed_" + number, "10" + number);
          const killed = await submit();
          await both(`i-killed-${number}`, killed, {
            async meanwhile() {
              await at(step, 2);
              const dying = start();
              await until("a step under way", asleep);
              await dying.crash();
              await until("the end of its session", async () => !(await working()));
              await unhinder([native]);
              note(
                `i-killed-${number}-meanwhile`,
                await unitStates(native, killed),
                await probe({ owner: "another-worker" }),
              );
              await control.query("UPDATE platform_control_leases SET expires_at=now()");
              await lapse();
              return worked(() => probe());
            },
          });
          await scene("deposed_" + number);
          await arranged("create", "deposed", "obs_deposed_" + number, "11" + number);
          const deposed = await submit();
          await both(`i-deposed-${number}`, deposed, {
            async meanwhile() {
              await at(step, 3);
              const losing = start();
              await until("a step under way", asleep);
              await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
              await control.query(
                "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
              );
              note(`i-deposed-${number}-meanwhile`, await losing.receipt(), await unitStates(native, deposed));
              await unhinder([native]);
              await control.query("DELETE FROM platform_control_leases");
              await lapse();
              return worked(() => probe());
            },
          });
          await scene("halted_" + number);
          await arranged("create", "halted", "obs_halted_" + number, "12" + number);
          await arranged("create", "waiting", "obs_waiting_" + number, "13" + number);
          const stopped = await submit();
          await both(`i-halted-${number}`, stopped, {
            async meanwhile() {
              await at(step, 1);
              const stopping = start();
              await until("a step under way", asleep);
              stopping.stop();
              note(`i-halted-${number}-meanwhile`, await stopping.receipt(), await unitStates(native, stopped));
              await unhinder([native]);
              return worked(() => probe());
            },
          });
        }
        await scene("turns");
        await arranged("create", "turn", "obs_turn", "140");
        const turns = await submit();
        await both("i-turns", turns, {
          async meanwhile() {
            await at(steps[0], 1);
            const turn = start();
            await until("a step under way", asleep);
            note("i-turns-meanwhile", await probe({ owner: "another-worker" }));
            const receipt = await turn.receipt();
            await unhinder([native]);
            return receipt;
          },
        });
        console.info("i: workers that die, stop or lose their lease, and two at once");

        // Someone else changes a candidate while a unit is about to approve it.
        const theirs = (type: string, payload: JsonObject) => (candidateId: string) =>
          moving(
            catalogMergeCandidateStreamId(candidateId),
            "catalog.merge-candidate." + type,
            { candidateId, ...payload },
            "evt_theirs_" + candidateId,
          );
        const changes = {
          stale: theirs("marked-stale", { reason: "Theirs.", staleAt: AT, triggeredByObservationIds: [] }),
          ignored: theirs("ignored", {
            ignoredAt: AT,
            audit: { action: "ignore", actor, reason: "Theirs.", decidedAt: AT } as unknown as JsonObject,
          }),
        };
        for (const [at, change] of (["stale", "ignored"] as const).entries()) {
          await scene(change);
          await arranged("create", change, "obs_" + change, "15" + at);
          const moved = await submit();
          const append = changes[change](idOf(change));
          await both("j-" + change, moved, {
            async meanwhile() {
              const receipt = await against(native, ...append, () => probe());
              note(`j-${change}-meanwhile`, receipt, await unitStates(native, moved));
              await lapse();
              return worked(() => probe());
            },
            async theirs() {
              const receipt = await against(inc, ...append, incumbent);
              note(`j-${change}-incumbent`, receipt, await unitStates(inc, moved));
              await lapse([inc]);
              return incumbent();
            },
          });
        }
        // At the last attempt of a unit that ends it.
        await scene("exhausted");
        await arranged("create", "exhausted", "obs_exhausted", "152");
        const exhausted = await submit();
        await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [exhausted]);
        await lapse([inc]);
        await copy();
        const last = changes.stale(idOf("exhausted"));
        note("j-exhausted", await against(native, ...last, () => probe()), await against(inc, ...last, incumbent));
        for (const db of [native, inc])
          note("j-exhausted-says", await outcomes(db, exhausted), await unitStates(db, exhausted));
        console.info("j: candidates that others change");

        const reserved = (label: string, outcome?: string) =>
          reserve(catalogMergeCandidateTargetId(idOf(label)), label, outcome);
        await scene("reserved");
        for (const [at, label] of ["open", "committed", "unreserved"].entries())
          await arranged("create", label, "obs_" + label, "16" + at);
        await reserved("open", "OPEN");
        await reserved("committed", "COMMITTED");
        await both("k-reserved", await submit());
        await scene("unsettled");
        await arranged("create", "unsettled", "obs_unsettled", "163");
        const settled = await reserved("unsettled");
        const unsettled = await submit();
        await copy();
        note("k-unsettled", await probe(), await unitStates(native, unsettled));
        note(
          "k-unsettled-incumbent",
          await incumbent(),
          await unitStates(inc, unsettled),
          await outcomes(inc, unsettled),
        );
        await settled("COMMITTED");
        await lapse([native, inc]);
        note("k-settled-since", await worked(() => probe()), await incumbent());
        for (const db of [native, inc]) note("k-settled-says", await outcomes(db, unsettled));
        // One that is still held at the last attempt of its unit ends it, and nothing of that attempt is kept.
        await scene("held");
        await arranged("create", "held", "obs_held", "164");
        await reserved("held");
        const heldJob = await submit();
        await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [heldJob]);
        await lapse([inc]);
        await copy();
        note("k-held", await probe(), await incumbent());
        for (const db of [native, inc]) note("k-held-says", await outcomes(db, heldJob), await unitStates(db, heldJob));
        expect(
          (await all(native, EVENTS, [0])).filter(
            ({ stream_id }) => stream_id === catalogMergeCandidateStreamId(idOf("held")),
          ),
        ).toHaveLength(1);
        console.info("k: reserved categories");

        // An operator cancels the job while its second candidate is under way, which still counts as done.
        await scene("cancelled");
        for (const [at, label] of ["cancelled_1", "cancelled_2", "cancelled_3"].entries())
          await arranged("create", label, "obs_" + label, "17" + at);
        const cancelled = await submit();
        const cancelling = async (db: PgTransactionalPool, pass: () => Promise<string>) => {
          await hinder(
            "IF NEW.event_type='catalog.merge-candidate.promotion-planned' THEN PERFORM pg_sleep(1.5); END IF",
            [db],
          );
          const running = pass();
          await ended(db, cancelled, 1);
          await until("its second candidate", asleep);
          await servicesOf(db).sourceObservations.cancelCatalogMergeCandidateBulkJob({
            jobId: cancelled,
            context: asked,
          });
          const receipt = await running;
          await unhinder([db]);
          return receipt;
        };
        await both("l-cancelled", cancelled, {
          meanwhile: () => cancelling(native, () => probe()),
          theirs: () => cancelling(inc, incumbent),
        });
        note("l-cancelled-units", await unitStates(native, cancelled));
        // A job of another version of the application fails.
        await scene("malformed");
        await arranged("create", "malformed", "obs_malformed", "173");
        const malformed = await submit();
        await inc.query(`UPDATE ${JOBS} SET payload=payload||'{"promotionApplicationVersion":2}' WHERE job_id=$1`, [
          malformed,
        ]);
        await both("l-malformed", malformed);
        console.info("l: jobs that end early");

        // Where provider send windows may be armed, a job that is not bound to the one it was asked in is not worked on.
        const windows = { CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true", DEPLOYMENT_ENVIRONMENT: "staging" };
        const windowed = servicesUnder(windows);
        for (const [at, label] of ["bound", "unbound"].entries()) {
          await scene(label);
          await arranged("create", label, "obs_" + label, "18" + at);
          const job = await submit(windowed);
          if (label === "unbound")
            await plainly("DELETE FROM catalog_provider_send_job_bindings WHERE job_id=$1", [job]);
          await both("m-" + label, job, {
            meanwhile: () => worked(() => probe({ windows: true })),
            theirs: () => drained(windowed, otherControl),
          });
        }
        console.info("m: provider send windows");

        // The profile a plan was made under may lose its authority before the plan is applied, but not to a
        // later version of itself.
        const profile = tcgdexPokemonCardSourceObservationMappingContract;
        for (const [at, [label, change]] of Object.entries({ revoked: withdraw, replaced: replace }).entries())
          for (const begun of [false, true]) {
            const name = label + (begun ? "_begun" : "");
            await scene(name);
            await arranged("create", name, "obs_" + name, `19${at}${Number(begun)}`);
            const job = await submit();
            if (begun) await dying("b").processNextBulkReviewJob({ claimOwnerId: WORKER, claimTtlMs: 120_000 });
            await change(profile);
            await both("n-" + name, job);
            await restore(profile);
          }
        console.info("n: profiles that change");

        // Pictures are asked for, made and kept with no transaction open.
        ask();
        const png = { type: "image/png" };
        const garbage = Buffer.from("not a picture");

        // The picture of a Magic card comes from Scryfall, and a card whose picture cannot be had goes without.
        const magicCard = (label: string, number: string, image: string) => {
          const own = (unit: "mtgjson-card" | "scryfall-card-print"): CatalogProviderSourceObservationInput =>
            JSON.parse(
              JSON.stringify(magicObservation(unit, { collectorNumber: number })).replaceAll("14240", "914" + number),
            );
          const { normalized, ...rest } = own("scryfall-card-print");
          return magic(label, own("mtgjson-card"), {
            ...rest,
            normalized: { ...normalized, imageUrls: [image] } as typeof normalized,
          });
        };
        const scryfall = (name: string, given: Answer) => answer("cards.scryfall.io", name, given);
        await scene("magic");
        const front = scryfall("png/drawn.png", { ...png, body: await drawn(3) });
        await magicCard("drawn", "201", front);
        for (const [at, [label, given]] of Object.entries<Answer>({
          jpeg: { type: "image/jpeg; charset=binary", body: await drawn(5, "jpeg", 488, 680) },
          absent: { status: 404 },
          unavailable: { status: 503 },
          text: { type: "text/html", body: Buffer.from("<p>") },
          broken: { ...png, body: garbage },
          empty: png,
          moved: { status: 302, to: front },
          large: { ...png, body: Buffer.alloc((10 << 20) + 1) },
          away: { status: 302, to: "https://images.fixture.invalid/away.png" },
          around: { status: 302, to: "https://cards.scryfall.io/around.png" },
        }).entries())
          await magicCard(label, `21${at}`, scryfall(label + ".png", given));
        await magic("reference", magicObservation("mtgjson-card", { collectorNumber: "202" }));
        await pictured("o-magic", await submit());
        await pictured("o-magic-again", await submit());
        // Its Item may have the same picture already, or another one.
        await scene("redrawn");
        const repainted = scryfall("png/repainted.png", { ...png, body: await drawn(7) });
        for (const [label, number, image] of [
          ["same", "221", front],
          ["repainted", "222", repainted],
        ] as const) {
          await magicCard(label, number, image);
          const { observationId } = magicObservation("scryfall-card-print", { collectorNumber: number });
          await picturing.sourceObservations.promoteObservation({ observationId, context: others });
        }
        answers.set(repainted, { ...png, body: await drawn(11) });
        await pictured("o-redrawn", await submit());
        console.info("o: pictures of Magic cards");

        // Those of the other games are needed, and what is wrong with one fails its card, but for one that TCGdex
        // does not have.
        const webp = { type: "image/webp" };
        await scene("pokemon");
        for (const [at, [label, given]] of Object.entries<Answer>({
          drawn: { ...webp, body: await drawn(13, "webp") },
          untyped: { body: await drawn(17, "webp", 600, 825) },
          absent: { status: 404 },
          denied: { status: 403 },
          png: { ...png, body: await drawn(13) },
          broken: { ...webp, body: garbage },
          empty: webp,
          away: { status: 302, to: "https://images.fixture.invalid/high.webp" },
        }).entries())
          await matched(label, [await pokemon("obs_pictured_" + label, `30${at}`, tcgdex("en/" + label, given))]);
        const elsewhere = { imageBaseUrl: "https://images.fixture.invalid/en/drawn", sourceImageUrls: [] };
        await matched("elsewhere", [await pokemon("obs_pictured_elsewhere", "309", elsewhere)]);
        await pictured("p-pokemon", await submit());
        await scene("redrawn_pokemon");
        const redone = tcgdex("en/again", { ...webp, body: await drawn(19, "webp") });
        await matched("again", [await pokemon("obs_again", "311", redone)]);
        await picturing.sourceObservations.promoteObservation({ observationId: "obs_again", context: others });
        await pictured("p-again", await submit());
        // One that its host has no more leaves the Item the one it has.
        await scene("gone_pokemon");
        const gone = tcgdex("en/gone", { ...webp, body: await drawn(67, "webp") });
        await matched("gone", [await pokemon("obs_gone", "312", gone)]);
        await picturing.sourceObservations.promoteObservation({ observationId: "obs_gone", context: others });
        answers.set(gone.imageBaseUrl + "/high.webp", { status: 404 });
        await pictured("p-gone", await submit());
        // While TCGdex cannot answer its card is tried again, but not without end.
        await scene("unavailable_pokemon");
        const unavailable = tcgdex("en/unavailable", { status: 503 });
        await matched("unavailable", [await pokemon("obs_unavailable", "313", unavailable)]);
        const waiting = await submit();
        await copy();
        await probe({ pictures: studio });
        await drained(picturing, otherControl);
        for (const db of [native, inc]) note("p-unavailable-first", await unitStates(db, waiting));
        answers.set(unavailable.imageBaseUrl + "/high.webp", { ...webp, body: await drawn(71, "webp") });
        await pictured("p-unavailable", waiting);
        await scene("unanswered_pokemon");
        for (const [at, [label, given]] of Object.entries<Answer>({
          late: { status: 408 },
          busy: { status: 429 },
          unavailable: { status: 503 },
          dropped: { dropped: true },
        }).entries())
          await matched(label, [await pokemon("obs_unanswered_" + label, `36${at}`, tcgdex("en/no_" + label, given))]);
        const unanswered = await submit();
        await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [unanswered]);
        await pictured("p-unanswered", unanswered);
        // A picture that never ends is given up after 15 seconds.
        await scene("stalled_pokemon");
        const stalled = tcgdex("en/stalled", { ...webp, stalled: true });
        await matched("stalled", [await pokemon("obs_stalled", "314", stalled)]);
        const ending = await submit();
        await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [ending]);
        await pictured("p-stalled", ending);
        // An applied card gets the picture that a later record names. None is waited for, and the rest is added.
        await scene("later_pokemon");
        const later: Record<string, Answer> = {
          drawn: { ...webp, body: await drawn(73, "webp") },
          absent: { status: 404 },
          unavailable: { status: 503 },
          corrected: { status: 503 },
        };
        for (const [at, label] of Object.keys(later).entries())
          await matched(label, [await pokemon("obs_later_" + label, `37${at}`)]);
        await submit();
        await drained(picturing, otherControl);
        for (const [at, [label, given]] of Object.entries(later).entries())
          await pokemon("obs_later_" + label, `37${at}`, {
            ...tcgdex("en/later_" + label, given),
            card: { ...tcgdexCard.card, localId: `37${at}`, ...(label === "corrected" && { rarity: "Uncommon" }) },
            catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: `sv01-37${at}`, revision: "later" },
          });
        await pictured("p-later", await submit());
        await pictured("p-later-again", await submit());
        // TCGdex may have no picture at an address that its record does not name, and then the card goes without.
        await scene("promo_pokemon");
        const page = { type: "text/html", body: Buffer.from("<p>") };
        const promos: Record<string, Answer> = {
          corrected: { status: 404 },
          unsaid: { status: 404 },
          arrived: page,
          denied: { status: 403 },
          named: page,
          unavailable: { status: 503 },
        };
        const itsPicture = (label: string) => "https://assets.tcgdex.net/en/me/mep/" + label;
        for (const [at, [label, given]] of Object.entries(promos).entries())
          await matched(label, [
            await pokemon(
              "obs_promo_" + label,
              `87${at}`,
              promo(label, `87${at}`, given, label === "named" ? itsPicture(label) : undefined),
            ),
          ]);
        const lastTry = async () => {
          const job = await submit();
          await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [job]);
          return job;
        };
        await pictured("p-promo", await lastTry());
        // A later record names another one, or none, and TCGdex has those it did not have.
        const promoSince = (label: string, number: string, given: Record<string, unknown>) =>
          pokemon("obs_promo_" + label, number, {
            card: { ...tcgdexCard.card, localId: number },
            catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: "sv01-" + number, revision: "later" },
            ...given,
          });
        await promoSince("corrected", "870", {
          ...tcgdex("en/corrected", { ...webp, body: await drawn(83, "webp") }),
          sourcePayload: { id: "mep-870", localId: "870", image: "https://assets.tcgdex.net/en/corrected" },
        });
        await promoSince("unsaid", "871", { imageBaseUrl: null, sourceImageUrls: [] });
        for (const [at, label] of ["unsaid", "arrived"].entries())
          answers.set(itsPicture(label) + "/high.webp", { ...webp, body: await drawn(85 + at, "webp") });
        await pictured("p-promo-later", await lastTry());
        await pictured("p-promo-again", await lastTry());
        // What the host of pokemon-tcg-data does not send is no picture at once.
        await scene("elsewhere_pokemon");
        for (const [at, [label, given]] of Object.entries<Answer>({
          drawn: { ...png, body: await drawn(95) },
          unavailable: { status: 503 },
          page: { ...png, body: garbage },
        }).entries())
          await matched(label, [await pokemon("obs_elsewhere_" + label, `88${at}`, filed(label, `88${at}`, given))]);
        await pictured("p-elsewhere", await submit());
        // TCGdex learns the finish an applied card was printed in. Its Item gets that one, and gives up the products
        // of the other, unless the card has both, nobody knows the new one or another candidate holds it.
        await scene("finished");
        const printedIn = {
          standard: [{ key: "standard", displayName: "Standard Set", sourceKey: "normal" }, { normal: true }],
          foil: [{ key: "holofoil", displayName: "Standard Set Foil", sourceKey: "holo" }, { holo: true }],
          both: [
            { key: "holofoil", displayName: "Standard Set Foil", sourceKey: "holo" },
            { normal: true, holo: true },
          ],
          unknown: [
            {
              ...{ key: "unknown-finish", displayName: "Unclassified Variant - Unknown Finish" },
              sourceKey: "unknownFinish",
            },
            { unknownFinish: true },
          ],
        } as const;
        const inFinish = (
          id: string,
          number: string,
          finish: keyof typeof printedIn,
          revision: string,
          rarity: string | null = "Common",
          name = "Empoleon",
          languageCode?: string,
        ) => {
          const [variant, variants] = printedIn[finish];
          const products = [id, id + "-" + finish].map((key) => ({
            providerKey: "tcgplayer",
            externalKey: "product:" + key,
          }));
          return pokemon(id, number, {
            ...(languageCode && { languageCode }),
            ...{ variant: { ...variant, parallelSet: false, isPrimaryImage: true }, variants },
            card: { ...tcgdexCard.card, localId: number, rarity, name },
            mergeIdentity: { ...tcgdexCard.mergeIdentity, cardNumber: number, variant: variant.key },
            catalogHashMaterial: {
              ...tcgdexCard.catalogHashMaterial,
              ...{ id: "sv01-" + number, name },
              variant: variant.key,
              revision,
            },
            externalCatalogItemReferences: products,
          });
        };
        const learned = {
          foil: ["foil"],
          "foil and rarer": ["foil", "Rare"],
          both: ["both"],
          unknown: ["unknown"],
          "unknown and rarer": ["unknown", "Rare"],
          taken: ["foil"],
        } as const satisfies Record<string, readonly [keyof typeof printedIn, string?]>;
        for (const [at, label] of Object.keys(learned).entries())
          await matched(label, [await inFinish("obs_finish_" + at, `40${at}`, "standard", "first")]);
        await matched("holder", [await inFinish("obs_finish_holder", "405", "foil", "first")]);
        await submit();
        await drained(picturing, otherControl);
        for (const [at, [finish, rarity]] of Object.values(learned).entries())
          await inFinish("obs_finish_" + at, `40${at}`, finish, "learned", rarity);
        await pictured("p-finished", await submit());
        await pictured("p-finished-again", await submit());
        for (const at of [0, 1]) await inFinish("obs_finish_" + at, `40${at}`, "standard", "back");
        await pictured("p-finished-back", await submit());
        // TCGdex corrects the name of an applied card. Its Item goes by it while nobody gave it another one.
        await scene("recalled");
        const renamed = ["corrected", "corrected and foil", "titled by an operator", "the same"] as const;
        const called = async (revision: string, name: string, finish: keyof typeof printedIn = "standard") => {
          for (const [at, label] of renamed.entries())
            await inFinish(
              ...(["obs_renamed_" + at, `41${at}`, at === 1 ? finish : "standard", revision, "Common"] as const),
              label === "the same" ? "Empoleon" : name,
            );
        };
        for (const [at, label] of renamed.entries())
          await matched(label, [await inFinish("obs_renamed_" + at, `41${at}`, "standard", "first")]);
        await submit();
        await drained(picturing, otherControl);
        const renamedItem = (label: string) => "catalog.item-" + catalogMergeCandidateTargetId(idOf(label));
        await services.items.commandHandler({
          streamId: renamedItem("titled by an operator"),
          command: { type: "ReviseCatalogItemMetadata", title: english("Empoleon Level X") },
          context: others,
        });
        const renames = async (tag: string) => {
          await pictured(tag, await submit());
          for (const label of renamed) {
            const titles = await all(
              native,
              `SELECT payload#>>'{title,values,en}' AS title FROM event_store_events WHERE stream_id=$1
                AND event_type IN ('catalog.catalog-item.created','catalog.catalog-item.metadata-revised')
                ORDER BY stream_version`,
              [renamedItem(label)],
            );
            note(`${tag}-${label}`, titles.map(({ title }) => title).join(" > "));
          }
        };
        await called("corrected", "Empoleon LV.X", "foil");
        await renames("p-renamed");
        await renames("p-renamed-again");
        await called("back", "Empoleon", "foil");
        await renames("p-renamed-back");
        // One that an operator gave the Item is not replaced, nor is another one asked for.
        await scene("operated");
        const supplied = scryfall("operated.png", { status: 404 });
        const operated = {
          pokemon: await matched("operated", [await pokemon("obs_operated", "381")]),
          magic: await magicCard("operated magic", "291", supplied),
        };
        await submit();
        await drained(picturing, otherControl);
        await project();
        answers.set(supplied, { ...png, body: await drawn(79) });
        await pokemon("obs_operated", "381", {
          ...tcgdex("en/operated", { ...webp, body: await drawn(83, "webp") }),
          card: { ...tcgdexCard.card, localId: "381" },
          catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: "sv01-381", revision: "later" },
        });
        const addressed = (catalogItemId: string, imageUrls: readonly string[]) =>
          services.items.commandHandler({
            streamId: "catalog.item-" + catalogItemId,
            command: { type: "SetCatalogItemImageUrls", imageUrls },
            context: others,
          });
        const operators = ["https://pictures.fixture.invalid/operator.webp"];
        // Neither is one that the operator took away since.
        for (const [tag, imageUrls] of [
          ["p-operated", operators],
          ["p-operated-removed", []],
        ] as const) {
          for (const candidateId of Object.values(operated))
            await addressed(catalogMergeCandidateTargetId(candidateId), imageUrls);
          await pictured(tag, await submit());
        }
        // An Item that a candidate brings up to date keeps what an operator chose, and gets the next picture of another.
        await scene("chosen");
        const lastOf = async (catalogItemId: string) =>
          (
            await all(
              inc,
              "SELECT payload->'imageUrls' AS urls FROM event_store_events WHERE stream_id=$1 AND event_type='catalog.catalog-item.image-urls-set' ORDER BY stream_version DESC LIMIT 1",
              ["catalog.item-" + catalogItemId],
            )
          )[0]!.urls as readonly string[];
        for (const [at, label] of ["given", "removed", "restored", "earlier"].entries()) {
          const id = "obs_chosen_" + label;
          const number = "39" + at;
          await pokemon(id, number, tcgdex("en/chosen-" + label, { ...webp, body: await drawn(87 + at, "webp") }));
          const promoted = await picturing.sourceObservations.promoteObservation({
            observationId: id,
            context: others,
          });
          const catalogItemId = promoted.catalogItemId!;
          const own = await lastOf(catalogItemId);
          await addressed(catalogItemId, label === "removed" ? [] : operators);
          if (label === "restored") await addressed(catalogItemId, own);
          // An address that a record named is the provider's, also when the next one names another.
          if (label === "earlier") {
            const { normalized } = (await getSourceObservationDetail(inc, id))!;
            await addressed(catalogItemId, (normalized as { imageUrls: readonly string[] }).imageUrls);
          }
          await pokemon(id, number, {
            ...tcgdex("en/next-" + label, { ...webp, body: await drawn(97 + at, "webp") }),
            card: { ...tcgdexCard.card, localId: number },
            catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: "sv01-" + number, revision: "next" },
          });
          await matched(label, [id]);
        }
        await pictured("p-chosen", await submit());
        // One that was giving an Item its next picture is finished with it, though only its address is there yet.
        await scene("halfway");
        const redrawn = scryfall("png/halfway.png", { ...png, body: await drawn(103) });
        await magicCard("halfway", "295", redrawn);
        const { observationId } = magicObservation("scryfall-card-print", { collectorNumber: "295" });
        await picturing.sourceObservations.promoteObservation({ observationId, context: others });
        answers.set(redrawn, { ...png, body: await drawn(107) });
        const begun = await submit();
        await interrupted({ commands: "SetCatalogItemImageUrls" }).processNextBulkReviewJob({
          claimOwnerId: WORKER,
          claimTtlMs: 120_000,
        });
        await pictured("p-halfway", begun);
        await scene("pictured_lorcana");
        const lorcanaImage = (name: string, given: Answer) => answer("images.scrydex.com", name + ".png", given);
        const plain = lorcanaImage("plain", { ...png, body: await drawn(23, "png", 734, 1024) });
        for (const [at, [label, image]] of Object.entries({
          plain,
          moved: lorcanaImage("moved", { status: 301, to: plain }),
          "moved to its other host": lorcanaImage("farther", {
            status: 302,
            to: answer("cdn.scrydex.com", "plain.png", { ...png, body: await drawn(59, "png", 734, 1024) }),
          }),
          // Only the hosts that Catalog knows of a provider are asked, whoever names another one.
          "moved away": lorcanaImage("away", {
            status: 302,
            to: answer("images.fixture.invalid", "plain.png", { ...png, body: await drawn(61) }),
          }),
          "moved without end": lorcanaImage("around", { status: 302, to: "https://images.scrydex.com/around.png" }),
          elsewhere: "https://images.fixture.invalid/plain.png",
          text: lorcanaImage("text", { type: "text/html", body: Buffer.from("<p>") }),
          broken: lorcanaImage("broken", { ...png, body: garbage }),
          absent: lorcanaImage("absent", { status: 410 }),
          // One that never ends is given up after 15 seconds too, and not tried again.
          stalled: lorcanaImage("stalled", { ...png, stalled: true }),
        }).entries())
          await matched(
            label,
            [await lorcana(20 + at, null, ["http://images.scrydex.com/first.png", image])],
            undefined,
            scrydexLorcanaCardPrintSourceObservationMappingContract,
          );
        await pictured("p-lorcana", await submit(), { hashes: true });
        console.info("p: pictures of the other games");

        // Without a place to keep them no picture is asked for, and one that is not taken is as good as none.
        await scene("unstored");
        await magicCard("magic", "231", front);
        const kept = tcgdex("en/kept", { ...webp, body: await drawn(29, "webp") });
        await matched("pokemon", [await pokemon("obs_unstored", "321", kept)]);
        const unstored = await submit();
        for (const side of [ofNative, ofIncumbent]) side.asks.length = 0;
        await both("q-unstored", unstored);
        expect([...ofNative.asks, ...ofIncumbent.asks]).toEqual([]);
        await scene("denied");
        await magicCard("denied", "232", front);
        const denied = await submit();
        for (const side of [ofNative, ofIncumbent]) side.bucket.refuses = true;
        await pictured("q-denied", denied);
        // What a store or a decoder that broke is said to have done is not the incumbent's.
        await scene("words");
        await matched("words", [await pokemon("obs_words", "322", kept)]);
        for (const [label, pictures, refuses] of [
          ["denied", studio, true],
          ["gone", { ...studio, maker: "/bin/false" }, false],
        ] as const) {
          const words = await submit();
          await copy();
          ofNative.bucket.refuses = refuses;
          note("q-words-" + label, await worked(() => probe({ pictures })), await outcomes(native, words));
        }
        ofIncumbent.bucket.refuses = false;
        await drained(picturing, otherControl, { worker: WORKER });
        // Nothing is asked of TCGplayer, whatever a record says.
        await scene("tcgplayer");
        const barred = answer("product-images.tcgplayer.com", "1.png", { ...png, body: await drawn(31) });
        await matched(
          "barred",
          [await lorcana(30, null, [barred])],
          undefined,
          scrydexLorcanaCardPrintSourceObservationMappingContract,
        );
        const tcgplayer = await submit();
        await pictured("q-tcgplayer", tcgplayer);
        expect([...ofNative.asks, ...ofIncumbent.asks]).toEqual([]);
        console.info("q: pictures that cannot be kept or may not be asked for");

        // A picture of the time before cards were cut to their shape is made again from its kept source.
        await scene("uncut");
        for (const [label, number] of [
          ["uncut", "331"],
          ["sourceless", "332"],
          ["swapped", "333"],
        ] as const) {
          const image = tcgdex("en/" + label, { ...webp, body: await drawn(Number(number), "webp") });
          await matched(label, [await pokemon("obs_" + label, number, image)]);
        }
        await drained(picturing, otherControl, { worker: (await submit()) && WORKER });
        for (const label of ["uncut", "sourceless", "swapped"]) {
          const item = catalogMergeCandidateTargetId(idOf(label));
          await plainly(
            "UPDATE event_store_events SET payload=replace(payload::text,'card-shape-v1','trim-alpha-v1')::jsonb WHERE stream_id=ANY($1)",
            [["catalog.item-" + item, "catalog.merge-candidate-" + idOf(label)]],
          );
          for (const [key, object] of ofIncumbent.objects)
            if (key.includes(item + "/product-image/source-")) {
              if (label === "sourceless") ofIncumbent.objects.delete(key);
              if (label === "swapped") ofIncumbent.objects.set(key, { ...object, body: await drawn(37, "webp") });
            }
        }
        await pictured("r-uncut", await submit());
        console.info("r: pictures that are cut again");

        // What befalls a worker while a provider takes its time. None gets the picture.
        let gate = Promise.resolve();
        const slow = tcgdex("en/slow", { ...webp, body: await drawn(41, "webp"), held: () => gate });
        const requested = () => until("a picture that was asked for", async () => ofNative.asks.length > 0);
        for (const [at, fate] of (["killed", "deposed", "stopped"] as const).entries()) {
          await scene("slow_" + fate);
          await matched(fate, [await pokemon("obs_slow_" + fate, `34${at}`, slow)]);
          const job = await submit();
          await pictured("s-" + fate, job, {
            async meanwhile() {
              let answered = () => {};
              gate = new Promise((resolve) => (answered = resolve));
              const pass = start({ pictures: studio });
              await requested();
              if (fate === "killed") {
                await pass.crash();
                await until("the end of its session", async () => !(await working()));
              } else if (fate === "stopped") pass.stop();
              else {
                await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
                await control.query(
                  "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
                );
              }
              const receipt = fate === "killed" ? "killed" : await pass.receipt();
              answered();
              note(`s-${fate}-meanwhile`, receipt, await unitStates(native, job));
              await control.query("DELETE FROM platform_control_leases");
              await lapse();
              return worked(() => probe({ pictures: studio }));
            },
          });
        }
        console.info("s: workers that end while a picture is made");

        // Games reuse the codes of their sets, and search gives each set a page of its own.
        const author = async (id: string, typeKey: string, key: string, partOf?: string) => {
          await services.referenceData.referenceRecordCommandHandler({
            streamId: "catalog.reference-record-" + id,
            command: {
              type: "CreateReferenceRecord",
              referenceRecordId: id as ReferenceRecordId,
              typeKey,
              key,
              name: english("Set " + key),
              relationships: partOf ? [{ relationshipType: "part-of", referenceId: partOf as ReferenceRecordId }] : [],
            },
            context: others,
          });
          return id;
        };
        const line = async (key: string) =>
          String(
            (
              await all(
                inc,
                "SELECT reference_record_id AS id FROM catalog_reference_records WHERE type_key='product-line' AND key=$1",
                [key],
              )
            )[0]?.id ?? (await author("ref_line_" + key, "product-line", key)),
          );
        await project();
        const [ofMagic, ofLorcana] = [await line("magic-the-gathering"), await line("disney-lorcana")];
        await project();
        const lorcanaCards = async (code: string, ...numbers: readonly number[]) => {
          for (const number of numbers)
            await matched(
              code + number,
              [await lorcana(number, null, undefined, code)],
              undefined,
              scrydexLorcanaCardPrintSourceObservationMappingContract,
            );
          return submit();
        };
        /** The sets with a key of these, and whether each is in use. */
        const sets = async (...codes: readonly string[]) =>
          (
            await all(
              native,
              `SELECT DISTINCT ON (stream_id) stream_id AS id,payload->>'typeKey' AS of,payload->>'key' AS key,
                (SELECT count(*) FROM event_store_events own WHERE own.stream_id=e.stream_id)::int AS events
                FROM event_store_events e WHERE event_type IN ('catalog.reference-record.created','catalog.reference-record.revised')
                  AND payload->>'typeKey' IN ('set','expansion') AND payload->>'key' ~* $1
                ORDER BY stream_id,global_position DESC`,
              [`(${codes.join("|")})$`],
            )
          )
            .map(
              ({ id, of, key, events }) =>
                `${String(id).replace("catalog.reference-record-", "")} ${of} ${key} ${events}`,
            )
            .join(", ");
        /** The read models do not show these yet. */
        const unproject = (...ids: readonly string[]) =>
          Promise.all(
            ["catalog_reference_records", "catalog_scope_records"].map((table) =>
              inc.query(`DELETE FROM ${table} WHERE reference_record_id=ANY($1)`, [ids]),
            ),
          );
        /** A set of the same game that is in use under an id of its own, and not projected. */
        const inUse = async (id: string, key: string) => {
          await author(id, "set", key, ofLorcana);
          await services.referenceData.referenceRecordCommandHandler({
            streamId: "catalog.reference-record-" + id,
            command: { type: "PublishReferenceRecord" },
            context: others,
          });
        };
        /** How many appends wait for whoever looks for a set. */
        const sharing = async () =>
          Number(
            (
              await all(
                native,
                `SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND mode='ShareLock'
                  AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`,
              )
            )[0]!.n,
          );
        const holders: Record<string, (code: string) => Promise<void>> = {
          free: async () => {},
          magic: async (code: string) => void (await author("ref_t_magic", "set", code, ofMagic)),
          unprojected: async (code: string) => void (await author("ref_t_unprojected", "expansion", code, ofMagic)),
          same: async (code: string) => void (await author("ref_t_same", "set", code, ofLorcana)),
          gameless: async (code: string) => void (await author("ref_t_gameless", "set", code)),
          written: async (code: string) =>
            void (await author("ref_t_written", "set", code.replace("e", "\u00e9"), ofLorcana)),
          both: async (code: string) => {
            await author("ref_t_both_1", "set", code, ofMagic);
            await author("ref_t_both_2", "expansion", "lorcana-" + code, ofMagic);
          },
        };
        for (const [at, [tag, holds]] of Object.entries(holders).entries()) {
          await scene("keys_" + tag);
          const code = "key" + at;
          await holds(code);
          const job = await lorcanaCards(code.toUpperCase(), 40 + at);
          if (tag === "unprojected") await unproject("ref_t_unprojected");
          await both("t-" + tag, job, { hashes: true });
          note(`t-${tag}-sets`, await sets(code));
        }
        // Each look for a set waits for the appends in progress, and holds no stream meanwhile.
        await scene("keys_open");
        await inUse("ref_t_open", "keyopen");
        const open = await lorcanaCards("KEYOPEN", 47);
        await both("t-open", open, {
          hashes: true,
          before: () => unproject("ref_t_open"),
          async meanwhile() {
            const looking = async () =>
              (
                await all(
                  native,
                  `SELECT EXISTS (SELECT FROM pg_locks held WHERE held.pid=waits.pid AND held.granted
                      AND (held.locktype='advisory' OR held.relation='event_store_streams'::regclass AND held.mode='RowExclusiveLock')) AS holds
                    FROM pg_locks waits WHERE waits.locktype='advisory' AND NOT waits.granted AND waits.mode='ExclusiveLock'
                      AND waits.database=(SELECT oid FROM pg_database WHERE datname=current_database())`,
                )
              ).map(({ holds }) => (holds ? "holds a stream" : "holds none"));
            const seen: string[] = [];
            const appending = [await native.connect(), await native.connect()];
            const begin = async (at: number) => {
              await appending[at]!.query("BEGIN");
              // What an append shares until its transaction ends.
              await appending[at]!.query("SELECT pg_advisory_xact_lock_shared('-8041932795057830931'::bigint)");
            };
            try {
              await begin(0);
              const receipt = probe();
              for (const at of appending.keys()) {
                await until("a look for a set", async () => (await looking()).length > 0);
                seen.push(...(await looking()));
                const next = at + 1 < appending.length ? begin(at + 1) : undefined;
                if (next) await until("the next append", async () => (await sharing()) > 0);
                await appending[at]!.query("COMMIT");
                await next;
              }
              const told = await receipt;
              note("t-open-meanwhile", ...seen);
              return told;
            } finally {
              for (const client of appending) client.release();
            }
          },
        });
        note("t-open-sets", await sets("keyopen"));
        // Another card finds the set by the key it was given, and needs nobody's leave for that.
        await scene("keys_again");
        const lease = (until: string) =>
          inc.query(
            `INSERT INTO catalog_sync_fanout_leases VALUES ('catalog-scope-creation','another',now()+interval '${until}')`,
          );
        const unlease = () => inc.query("DELETE FROM catalog_sync_fanout_leases");
        const known = await lorcanaCards("KEY1", 51);
        await lease("1 hour");
        await both("t-again", known, { hashes: true });
        await unlease();
        note("t-again-sets", await sets("key1"));
        // While someone else creates sets a new one waits, and is given up at the last attempt.
        await scene("keys_waiting");
        const waited = await lorcanaCards("KEY8", 52);
        await both("t-waiting", waited, {
          hashes: true,
          async meanwhile() {
            await native.query(
              "INSERT INTO catalog_sync_fanout_leases VALUES ('catalog-scope-creation','another',now()+interval '3 seconds')",
            );
            const began = Date.now();
            const receipt = await probe();
            expect(Date.now() - began).toBeGreaterThan(2_500);
            return receipt;
          },
        });
        // One that waited long asks for its picture in the next pass, as this one might not last for it.
        await scene("keys_waiting_picture");
        const drawing = answer("images.scrydex.com", "waited.png", { ...png, body: await drawn(67, "png", 734, 1024) });
        await matched(
          "waited",
          [await lorcana(57, null, [drawing], "KEYP")],
          undefined,
          scrydexLorcanaCardPrintSourceObservationMappingContract,
        );
        const parked = await submit();
        await pictured("t-waiting-picture", parked, {
          hashes: true,
          async meanwhile() {
            await native.query(
              "INSERT INTO catalog_sync_fanout_leases VALUES ('catalog-scope-creation','another',now()+interval '20 seconds')",
            );
            const receipt = await probe({ pictures: studio });
            note("t-waiting-picture-first", receipt, await unitStates(native, parked), `${ofNative.asks.length} asked`);
            return worked(() => probe({ pictures: studio }));
          },
        });
        await scene("keys_busy");
        const busyJob = await lorcanaCards("KEY9", 53);
        await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [busyJob]);
        await lease("1 hour");
        await both("t-busy", busyJob, { hashes: true });
        await unlease();
        note("t-busy-sets", await sets("key9"));
        // A set the read models do not show is found in the events, from as far as the worker's
        // projection surely shows them. Only the one it says to have applied is missed.
        const records = "catalog-reference-data-projection:catalog:v1";
        const generation = (state: string) =>
          inc.query(
            `INSERT INTO event_projection_group_generations (target_context_name,projection_name,state,updated_at)
              VALUES ('catalog','catalog-reference-data-projection','${state}',now())
              ON CONFLICT (target_context_name,projection_name) DO UPDATE SET state=EXCLUDED.state`,
          );
        const lost = () =>
          inc.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [records]);
        const marked = async () => {
          await lost();
          await inc.query(
            `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
              SELECT 'subscription',checkpoint_key,last_global_position,now()
                FROM event_subscription_checkpoints WHERE checkpoint_key=$1`,
            [records],
          );
        };
        const states: Record<string, (id: string) => Promise<unknown>> = {
          applied: async () => {},
          later: (id) =>
            inc.query(
              `UPDATE event_subscription_checkpoints SET last_global_position=
                  (SELECT min(global_position)-1 FROM event_store_events WHERE stream_id=$2) WHERE checkpoint_key=$1`,
              [records, id],
            ),
          rebuilt: () => generation("rebuilding"),
          crashed: lost,
          blocked: (id) =>
            inc.query(
              `INSERT INTO event_projection_blocked_streams
                  (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
                  SELECT $1,stream_id,min(global_position),1,max(global_position),'blocked',now()
                    FROM event_store_events WHERE stream_id=$2 GROUP BY stream_id`,
              [records, id],
            ),
        };
        for (const [at, [tag, reached]] of Object.entries(states).entries()) {
          await scene("read_" + tag);
          const [code, id] = ["read" + at, "ref_t_" + tag];
          await author(id, "set", code, ofMagic);
          await both("t-" + tag, await lorcanaCards(code.toUpperCase(), 60 + at), {
            hashes: true,
            async before() {
              await generation("active");
              await marked();
              await unproject(id);
              await reached("catalog.reference-record-" + id);
            },
          });
          note(`t-${tag}-sets`, await sets(code));
          await marked();
          await inc.query("DELETE FROM event_projection_blocked_streams WHERE projection_key=$1", [records]);
          await inc.query(
            "DELETE FROM event_projection_group_generations WHERE projection_name='catalog-reference-data-projection'",
          );
        }
        console.info("t: sets whose keys others hold");

        // A database error while a new set is written ends the attempt, which counts.
        await scene("hindered");
        const hindered = await lorcanaCards("HINDER", 54);
        await both("u-hindered", hindered, {
          hashes: true,
          async meanwhile() {
            await hinder(
              "IF NEW.event_type='catalog.reference-record.created' THEN RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'; END IF",
              [native],
            );
            note("u-hindered-meanwhile", await probe(), await unitStates(native, hindered));
            await unhinder([native]);
            await lapse();
            return worked(() => probe());
          },
        });
        console.info("u: reference data that cannot be written at once");

        // A stale candidate that was deferred can be approved, with the observations that are left in it.
        await scene("left");
        await arranged("create", "superseded", "obs_superseded", "350");
        await matched("removed", [await pokemon("obs_removed_1", "351"), await pokemon("obs_removed_2", "351")]);
        const joining: CatalogMergeCandidateReviewSnapshot["membership"][number][] = [];
        await matched(
          "added",
          [await pokemon("obs_added_1", "352"), await pokemon("obs_added_2", "352")],
          (snapshot) => {
            const [first, second] = snapshot.membership;
            joining.push(first!);
            return { ...snapshot, membership: [second!] };
          },
        );
        const leaving: Readonly<Record<string, CatalogMergeCandidateCommand>> = {
          superseded: {
            type: "SupersedeCatalogMergeCandidate",
            successorCandidateIds: ["mrg_successor"],
            supersededAt: AT,
          },
          removed: {
            type: "RemoveObservationFromCatalogMergeCandidate",
            observationId: "obs_removed_1",
            reason: "Gone.",
            removedAt: AT,
          },
          added: { type: "AddObservationToCatalogMergeCandidate", member: joining[0]!, updatedAt: AT },
        };
        for (const [label, command] of Object.entries(leaving)) {
          await onCandidate(idOf(label), command, {
            type: "DeferCatalogMergeCandidate",
            reason: "Later.",
            actor,
            deferredAt: AT,
          });
          await approve(idOf(label));
        }
        await both("v-left", await submit());
        console.info("v: candidates whose observations changed");

        // A profile that is withdrawn while the picture of a finished Item is made adds nothing to it.
        await scene("withdrawn");
        const late = scryfall("png/late.png", { ...png, body: await drawn(43), held: () => gate });
        await magicCard("withdrawn", "241", late);
        await submit();
        await drained(services, otherControl);
        const withdrawn = await submit();
        const ofCard = magicObservation("scryfall-card-print", { collectorNumber: "241" });
        const ofScryfall = {
          providerKey: ofCard.providerKey,
          profileKey: ofCard.sourceProfileKey,
          profileVersion: ofCard.sourceProfileVersion,
        } as Identity;
        /** A pass of each lane, in which this happens to its copy before its picture comes. */
        const overtaken = (act: (db: PgTransactionalPool) => Promise<unknown>) => {
          const pass = async (db: PgTransactionalPool, side: typeof ofNative, begin: () => Promise<string>) => {
            let answered = () => {};
            gate = new Promise((resolve) => (answered = resolve));
            const receipt = begin();
            await until("a picture that was asked for", async () => side.asks.length > 0);
            await act(db);
            answered();
            return receipt;
          };
          return {
            meanwhile: () => pass(native, ofNative, () => probe({ pictures: studio })),
            theirs: () => pass(inc, ofIncumbent, () => drained(picturing, otherControl)),
          };
        };
        await pictured(
          "w-withdrawn",
          withdrawn,
          overtaken((db) => withdraw(ofScryfall, db)),
        );
        await restore(ofScryfall);
        // Before a card is applied, that refuses it, and a change of its Item ends the attempt. Neither keeps a plan.
        const held = async (label: string, number: string, seed: number) =>
          matched(label, [
            await pokemon(
              "obs_" + label,
              number,
              tcgdex("en/" + label, { ...webp, body: await drawn(seed, "webp"), held: () => gate }),
            ),
          ]);
        const plans = async (db: PgQueryable, label: string) => {
          const stream = catalogMergeCandidateStreamId(idOf(label));
          const events = await all(db, "SELECT 1 FROM event_store_events WHERE stream_id=$1", [stream]);
          return `${events.length} of its events`;
        };
        await scene("refused_late");
        await held("refused_late", "384", 109);
        await pictured(
          "w-refused",
          await submit(),
          overtaken((db) => withdraw(profile, db)),
        );
        await restore(profile);
        note("w-refused-keeps", await plans(native, "refused_late"), await plans(inc, "refused_late"));
        for (const [at, [label, command]] of Object.entries<CatalogItemCommand>({
          archived: { type: "ArchiveCatalogItem" },
          reworded: { type: "ReviseCatalogItemMetadata", title: english("Theirs") },
        }).entries()) {
          await scene(label);
          await held(label, `38${at + 5}`, 113 + at * 14);
          const { catalogItemId } = await picturing.sourceObservations.promoteObservation({
            observationId: "obs_" + label,
            context: others,
          });
          const job = await submit();
          const { meanwhile, theirs } = overtaken((db) =>
            servicesOf(db).items.commandHandler({
              streamId: "catalog.item-" + catalogItemId,
              command,
              context: others,
            }),
          );
          await pictured("w-" + label, job, {
            async meanwhile() {
              note(`w-${label}-first`, await meanwhile(), await unitStates(native, job), await plans(native, label));
              await lapse();
              return worked(() => probe({ pictures: studio }));
            },
            async theirs() {
              note(`w-${label}-incumbent`, await theirs(), await unitStates(inc, job), await plans(inc, label));
              await lapse([inc]);
              return drained(picturing, otherControl);
            },
          });
        }
        console.info("w: a profile that is withdrawn meanwhile");

        // A card whose printed name nobody can read gets its English one once Scryfall's says so, unless somebody
        // gave its Item a name or the template that shows it lacks something.
        await scene("names");
        const printed = "|DEACc.";
        const ofPhyrexian = (number: string, facts: JsonObject, scryfallRarity = "uncommon") => {
          const { normalized, ...rest }: CatalogProviderSourceObservationInput = JSON.parse(
            JSON.stringify(
              magicObservation("scryfall-card-print", {
                collectorNumber: number,
                scryfallRarity,
                scryfallCard: { lang: "ph", ...facts },
              }),
            ).replaceAll("14240", "914" + number),
          );
          return { ...rest, normalized: { ...normalized, imageUrls: [front] } as typeof normalized };
        };
        const aside = { unreadable_printed_name: printed };
        const phyrexian = {
          renamed: "251",
          templated: "252",
          incomplete: "253",
          retitled: "254",
          refielded: "255",
          reviewed: "256",
          respelled: "257",
          english: "258",
        } as const;
        type Phyrexian = keyof typeof phyrexian;
        for (const [label, number] of Object.entries(phyrexian)) {
          const id = await keep(ofPhyrexian(number, label === "english" ? aside : { printed_name: printed }));
          const { candidateId, snapshot } = magicCandidate(await rowsOf([id]), scope);
          const { observationId, providerKey, sourceProfileKey, sourceProfileVersion } = snapshot.membership[0]!;
          const chosen: CatalogMergeCandidateReviewSnapshot["fieldProvenance"][number] = {
            fieldPath: "catalogItem.name",
            value: printed,
            observationId,
            providerKey,
            sourceProfileKey,
            sourceProfileVersion,
            confidence: "manual",
            evidence: {},
          };
          await created(
            label,
            candidateId,
            label === "reviewed" ? { ...snapshot, fieldProvenance: [chosen] } : snapshot,
          );
        }
        await submit();
        await drained(picturing, otherControl);
        await project();
        const itemOf = (label: Phyrexian) => catalogMergeCandidateTargetId(idOf(label));
        const onItem = (label: Phyrexian, command: CatalogItemCommand) =>
          services.items.commandHandler({ streamId: "catalog.item-" + itemOf(label), command, context: others });
        const fieldOf = async (label: Phyrexian, value: unknown) =>
          (
            await all(
              inc,
              `SELECT payload->>'fieldId' AS id FROM event_store_events
                WHERE stream_id=$1 AND event_type='catalog.catalog-item.field-value-set' AND payload->'value'=$2::text::jsonb`,
              ["catalog.item-" + itemOf(label), JSON.stringify(value)],
            )
          )[0]!.id as FieldId;
        // A field that a published Item needs cannot be cleared.
        for (const label of Object.keys(phyrexian) as Phyrexian[])
          if (label !== "incomplete") await onItem(label, { type: "PublishCatalogItem" });
        // These two were shown by their template before, and one of them has lost a word of it since.
        await inc.query(
          `UPDATE catalog_item_display_identity_recompute_work
            SET available_at=now()+CASE WHEN catalog_item_id=ANY($1) THEN interval '0' ELSE interval '1 day' END`,
          [[itemOf("templated"), itemOf("incomplete")]],
        );
        await services.items.processDisplayIdentityRecomputeBatch(others, { limit: 50 });
        await onItem("incomplete", {
          type: "ClearCatalogItemFieldValue",
          fieldId: await fieldOf("incomplete", phyrexian.incomplete),
        });
        const mine = english("Phyrexian card");
        await onItem("retitled", { type: "ReviseCatalogItemMetadata", title: mine });
        await onItem("refielded", {
          type: "SetCatalogItemFieldValue",
          fieldId: await fieldOf("refielded", english(printed)),
          value: mine,
        });
        for (const [label, number] of Object.entries(phyrexian))
          await keep(
            ofPhyrexian(
              number,
              label === "respelled" ? { printed_name: "Another" } : aside,
              label === "renamed" || label === "incomplete" ? "rare" : undefined,
            ),
          );
        await pictured("x-names", await submit());
        const named = await all(
          native,
          `SELECT stream_id,event_type,metadata,payload FROM event_store_events
            WHERE stream_id=ANY($1) AND metadata ? 'correctedByCandidateId' ORDER BY global_position`,
          [(Object.keys(phyrexian) as Phyrexian[]).map((label) => "catalog.item-" + itemOf(label))],
        );
        for (const label of Object.keys(phyrexian) as Phyrexian[]) {
          const written = named.filter(({ stream_id }) => stream_id === "catalog.item-" + itemOf(label));
          const shown = written.at(-1)?.payload as JsonObject | undefined;
          note(
            "x-names-" + label,
            written.map(({ event_type }) => String(event_type).split(".").at(-1)).join(", ") || "as it was",
            ...(shown?.resolutionStatus ? [`${shown.title}, ${shown.resolutionStatus}`] : []),
          );
        }
        await pictured("x-names-again", await submit());
        console.info("x: names that nobody can read");

        // A Japanese card is also shown by the English name that its own record settles.
        type Said = Readonly<{ name: string; dexId?: readonly number[]; category?: string }>;
        const floragato: Said = { name: "ニャローテ", dexId: [907] };
        const unnumbered: Said = { name: floragato.name };
        const trainer: Said = { name: "ミカンのまなざし", category: "Trainer" };
        const said = (label: string, number: string, card: Said, revision = 1, languageCode = "ja") =>
          pokemon("obs_named_" + label, number, {
            languageCode,
            card: { ...tcgdexCard.card, name: card.name, localId: number },
            set: { id: "SV1a", name: "トリプレットビート" },
            mergeIdentity: { ...tcgdexCard.mergeIdentity, setId: "SV1a", cardNumber: number },
            catalogHashMaterial: { id: "SV1a-" + number, name: card.name, revision },
            sourceImageUrls: [],
            sourcePayload: { id: "SV1a-" + number, category: "Pokemon", ...card },
          });
        const targetOf = (label: string) => catalogMergeCandidateTargetId(idOf(label));
        const onTarget = (label: string, command: CatalogItemCommand) =>
          services.items.commandHandler({ streamId: "catalog.item-" + targetOf(label), command, context: others });
        const facts = (type: string, itemId: string, value: string, of = "true") =>
          all(
            native,
            `SELECT ${value} AS said FROM event_store_events
              WHERE stream_id=$1 AND event_type='catalog.catalog-item.${type}' AND ${of} ORDER BY stream_version`,
            ["catalog.item-" + itemId],
          );
        const titled = async (tag: string, items: Readonly<Record<string, string>>) => {
          for (const [label, itemId] of Object.entries(items)) {
            const titles = await facts("display-identity-resolved", itemId, "payload->>'title'");
            note(`${tag}-${label}`, titles.map((title) => title.said).join(" > ") || "as it was");
          }
        };
        const targets = (labels: readonly string[]) =>
          Object.fromEntries(labels.map((label) => [label, targetOf(label)]));

        await scene("species");
        const species: Record<string, Said> = {
          settled: floragato,
          suffixed: { name: "ミライドンex", dexId: [1008] },
          paired: { name: "ピカチュウ&ゼクロムGX", dexId: [25, 644] },
          regional: { name: "パルデア ウパー", dexId: [194] },
          trainer,
        };
        for (const [at, [label, card]] of Object.entries(species).entries())
          await matched(label, [await said(label, "61" + at, card)]);
        await matched("translated", [await said("translated", "616", { name: "Floragato", dexId: [907] }, 1, "en")]);
        await said("linked", "617", floragato);
        const { catalogItemId: linked } = await services.sourceObservations.promoteObservation({
          observationId: "obs_named_linked",
          context: others,
        });
        await project();
        await matched("linked", ["obs_named_linked"], (snapshot) => ({
          ...snapshot,
          promotionIntent: "link-existing-catalog-item",
        }));
        await both("y-species", await submit());
        await titled("y-species", { ...targets([...Object.keys(species), "translated"]), linked: linked! });

        // Whoever takes over from a worker that ended before the name, or before the title that shows it, adds it.
        for (const [tag, before] of [
          ["nameless", "alias.proposed"],
          ["untitled", "catalog-item.display-identity-resolved"],
        ] as const) {
          await scene(`y_${tag}`);
          await matched(tag, [await said(tag, tag === "nameless" ? "621" : "622", floragato)]);
          const stopped = await submit();
          await interrupted({ before }).processNextBulkReviewJob({ claimOwnerId: WORKER, claimTtlMs: 120_000 });
          await both("y-" + tag, stopped);
          await titled("y", targets([tag]));
        }

        // An Item that was promoted before follows its record, and whoever names it by hand.
        await scene("renamed");
        const promotedAs: Record<string, Said> = {
          added: unnumbered,
          retitled: unnumbered,
          revoked: floragato,
          corrected: floragato,
          accepted: trainer,
          templated: floragato,
        };
        for (const [at, [label, card]] of Object.entries(promotedAs).entries())
          await matched(label, [await said(label, "63" + at, card)]);
        await submit();
        await incumbent();
        await project();
        for (const label of ["added", "accepted", "templated"]) await onTarget(label, { type: "PublishCatalogItem" });
        await project();
        await inc.query(
          `UPDATE catalog_item_display_identity_recompute_work
            SET available_at=now()+CASE WHEN catalog_item_id=$1 THEN interval '0' ELSE interval '1 day' END`,
          [targetOf("templated")],
        );
        await services.items.processDisplayIdentityRecomputeBatch(others, { limit: 50 });
        await said("added", "630", floragato, 2);
        await said("retitled", "631", floragato, 2);
        await said("corrected", "633", { ...floragato, dexId: [906] }, 2);
        await onTarget("retitled", { type: "ReviseCatalogItemMetadata", title: english("Floragato, staff promo") });
        const byHand = buildCatalogAliasCandidate({
          target: { kind: "catalog-item", targetKey: "card-name", targetId: targetOf("accepted") },
          aliasText: "Synthetic Trainer",
          aliasLanguageCode: "en",
          aliasType: "official-equivalent",
          confidence: "manual",
          reviewStatus: "accepted",
          provenance: {
            providerKey: "operator",
            sourceCategory: "curated-operator-mapping",
            sourceProfileKey: "manual",
            sourceProfileVersion: "1",
            mappingFingerprint: "manual",
          },
        });
        const itsName = (
          await all(inc, "SELECT alias_hash FROM catalog_item_aliases WHERE catalog_item_id=$1", [targetOf("revoked")])
        )[0]!.alias_hash;
        for (const [aliasHash, command] of [
          [byHand.aliasHash, { type: "ProposeCatalogAlias", candidate: byHand, actor: "operator" }],
          [String(itsName), { type: "RevokeCatalogAlias", actor: "operator", reason: "Wrong name." }],
        ] as const)
          await services.catalogAliases.catalogAliasCommandHandler({
            streamId: catalogAliasStreamId(aliasHash),
            command,
            context: others,
          });
        await both("y-renamed", await submit());
        await titled("y-renamed", targets(Object.keys(promotedAs)));
        await both("y-renamed-again", await submit());
        console.info("y: English names of Japanese cards");

        // One whose record has no rarity gets the one of the English print of the same artwork, once all of the
        // English set is there.
        const palafin = {
          category: "Pokemon",
          illustrator: "Synthetic Artist",
          hp: 340,
          retreat: 2,
          attacks: [{ cost: ["Water"], damage: 250 }],
        };
        const setsOfArt = {
          ja: { id: "SV8a", name: "Synthetic Japanese set", cardCount: { official: 187, total: 237 } },
          en: { id: "sv08.5", name: "Synthetic English set", cardCount: { official: 131, total: 6 } },
        };
        const art = (
          languageCode: keyof typeof setsOfArt,
          number: string,
          { rarity = null, revision = 1, ...own }: Readonly<Record<string, unknown>> = {},
        ) => {
          const { cardCount, ...set } = setsOfArt[languageCode];
          const id = `${set.id}-${number}`;
          const name = String(own.name ?? "Card " + id);
          return pokemon("obs_art_" + number, number, {
            externalKey: id,
            languageCode,
            card: { ...tcgdexCard.card, name, localId: number, rarity },
            set,
            mergeIdentity: { ...tcgdexCard.mergeIdentity, setId: set.id, cardNumber: number },
            catalogHashMaterial: { id, name, revision },
            sourceImageUrls: [],
            sourcePayload: { ...palafin, id, localId: number, set: { ...set, cardCount }, ...own, name },
          });
        };
        const arts: Record<string, Readonly<Record<string, unknown>>> = {
          known: { illustrator: "Artist 0" },
          alone: { illustrator: "Nobody Else" },
          disputed: { illustrator: "Artist 2" },
          reviewed: { illustrator: "Artist 0" },
          given: { illustrator: "Artist 0" },
          cleared: { illustrator: "Artist 0" },
          stated: { illustrator: "Artist 0" },
          restated: { illustrator: "Artist 1" },
          named: { illustrator: "ARTIST, 1", name: "イルカマンex", dexId: [964] },
        };
        const numbered = (label: string) => String(200 + Object.keys(arts).indexOf(label));
        await scene("art_rares");
        for (const [label, card] of Object.entries(arts))
          await matched(label, [await art("ja", numbered(label), card)], (snapshot) => {
            if (label !== "reviewed") return snapshot;
            const { observationId, providerKey, sourceProfileKey, sourceProfileVersion } = snapshot.membership[0]!;
            const chosen = { observationId, providerKey, sourceProfileKey, sourceProfileVersion, evidence: {} };
            return {
              ...snapshot,
              fieldProvenance: [{ ...chosen, fieldPath: "catalogItem.rarity", value: null, confidence: "manual" }],
            };
          });
        const rarityId = "fld_seed_rarity" as FieldId;
        const prints = ["Special illustration rare", "Illustration rare", "Illustration rare", "Ultra Rare", "Common"];
        for (const [at, rarity] of prints.entries())
          await art("en", String(151 + at), { rarity, illustrator: "Artist " + (at === 3 ? 2 : at) });
        const rarities = async (tag: string, labels = Object.keys(arts)) => {
          for (const label of labels) {
            const value = "concat_ws(' of ',payload->>'value',metadata->>'rarityFromEnglishExternalKey')";
            const ofRarity = `payload->>'fieldId'='${rarityId}'`;
            const set = await facts("field-value-set", targetOf(label), value, ofRarity);
            note(`${tag}-${label}`, set.map((rarity) => rarity.said).join(" > ") || "none");
          }
        };
        await both("z-incomplete", await submit());
        await rarities("z-incomplete");
        await submit();
        await incumbent();
        await project();
        await art("en", "156", { rarity: "Common", illustrator: "Artist 5" });
        for (const label of ["given", "cleared"])
          await onTarget(label, { type: "SetCatalogItemFieldValue", fieldId: rarityId, value: "Mine" });
        await onTarget("cleared", { type: "ClearCatalogItemFieldValue", fieldId: rarityId });
        await art("ja", numbered("stated"), { ...arts.stated, rarity: "Hyper rare", revision: 2 });
        await both("z-later", await submit());
        await rarities("z-later");
        await titled("z-later", targets(["named"]));
        await both("z-again", await submit());
        // The card's own rarity counts for more, also after it is withdrawn, and an English one may be corrected.
        await art("ja", numbered("known"), { ...arts.known, rarity: "Hyper rare", revision: 2 });
        await art("ja", numbered("stated"), { ...arts.stated, revision: 3 });
        await art("en", "152", { rarity: "Ultra Rare", illustrator: "Artist 1", revision: 2 });
        await both("z-restated", await submit());
        await rarities("z-restated", ["known", "stated", "restated"]);

        await scene("art_rare");
        await matched("first", [
          await art("ja", "221", { illustrator: "Artist 0", name: "イルカマンex", dexId: [964] }),
        ]);
        await both("z-first", await submit());
        await rarities("z", ["first"]);
        await titled("z-title", targets(["first"]));
        await scene("art_rare_stopped");
        await matched("stopped", [await art("ja", "222", { illustrator: "Artist 0" })]);
        const unfinished = await submit();
        await interrupted({ after: "merge-candidate.promotion-applied" }).processNextBulkReviewJob({
          claimOwnerId: WORKER,
          claimTtlMs: 120_000,
        });
        await both("z-stopped", unfinished);
        await rarities("z", ["stopped"]);

        // The rarity its own record states since needs no English print, in the same finish or another.
        await scene("art_rated");
        const rated = { rated: "standard", "rated and foil": "foil", "foil and then rated": "foil" } as const;
        // What TCGdex says later: of the last card the finish first, and its rarity after that.
        const withoutOne = { learned: "foil and then rated", stated: null } as const;
        for (const [at, label] of Object.keys(rated).entries())
          await matched(label, [
            await inFinish("obs_rated_" + at, `42${at}`, "standard", "first", null, "Empoleon", "ja"),
          ]);
        await submit();
        await drained(picturing, otherControl);
        for (const [revision, unrated] of Object.entries(withoutOne)) {
          for (const [at, [label, finish]] of Object.entries(rated).entries()) {
            const rarity = label === unrated ? null : "ACE SPEC Rare";
            await inFinish("obs_rated_" + at, `42${at}`, finish, revision, rarity, "Empoleon", "ja");
          }
          await pictured("z-" + revision, await submit());
          await rarities("z-" + revision, Object.keys(rated));
        }
        console.info("z: rarities of English prints");
      },
    );
    expect(receipts).toEqual(RECEIPTS);
  },
  900_000,
);

// What the native passes took, worked through, changed and could not do; what the incumbent processed.
const RECEIPTS: readonly string[] = [
  "a-created=ran 2 2 2 0 | processed 2",
  "a-created-says=other: promoted create; plain: promoted create",
  "a-again=ran 2 2 0 0 | processed 2",
  "a-again-says=other: skipped-not-eligible Catalog Merge Candidate application is already complete.; plain: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "b-lorcana=ran 2 2 2 0 | processed 2",
  "b-lorcana-says=lorcana1: promoted create; lorcana2: promoted create",
  "c-existing=ran 6 6 6 0 | processed 6",
  "c-existing-says=approved: promoted create; known: promoted create; lagging: promoted refresh; linked: promoted link-existing; pair: promoted create; refreshed: promoted refresh",
  "d-refused=ran 10 10 6 0 | processed 10",
  "d-refused-says=ambiguous: promoted create; begun: failed promotion-application-partial-target promotion-application-partial-target: cat_source_e95a70ee489a923f1d7e40de4689f92cf941e53f9fd892a011a3944c796a40ab; conflicting: skipped-not-eligible Catalog Merge Candidate is has-conflicts.; deferred: skipped-not-eligible Catalog Merge Candidate is deferred.; halfway: failed promotion-plan-blocked:member-revision-missing promotion-plan-blocked:member-revision-missing: obs_nowhere; numberless: failed promotion-plan-blocked:display-identity-unresolvable promotion-plan-blocked:display-identity-unresolvable: Targeted template is missing required fields.; outdated: failed promotion-plan-blocked:member-revision-missing promotion-plan-blocked:member-revision-missing: obs_outdated; turned: skipped-not-eligible Catalog Merge Candidate is has-conflicts.; unknown: skipped-not-eligible Catalog Merge Candidate was not found.; unretained: failed promotion-plan-blocked:member-revision-missing promotion-plan-blocked:member-revision-missing: obs_nowhere",
  "d-nameless=ran 1 1 1 0 | processed 1",
  "d-nameless-says=nameless: failed promotion-plan-blocked:missing-field-value promotion-plan-blocked:missing-field-value: Catalog Merge Candidate promotion requires proposed fact 'name'.",
  "d-twins=ran 2 2 2 0 | processed 2",
  "d-twins-says=second: promoted refresh; third: failed promotion-plan-blocked:ambiguous-duplicate-candidates promotion-plan-blocked:ambiguous-duplicate-candidates: cat_source_4d85261dec0c489d596ffde6c2782588037c1f84bb91f0d10a4a6ebe9ba19fa9, itm_twin",
  "d-unindexed=ran 1 1 1 0 | processed 1",
  "d-unindexed-says=unindexed: failed unexpected-promotion-error promotion-target-access-paths-unavailable:index-missing:catalog_promotion_item_reference_v1_idx",
  "e-create-a=ran 1 1 1 0 | processed 1",
  "e-create-a-says=interrupted: promoted create",
  "e-create-b=ran 1 1 1 0 | processed 1",
  "e-create-b-says=interrupted: promoted create",
  "e-create-c=ran 1 1 1 0 | processed 1",
  "e-create-c-says=interrupted: promoted create",
  "e-create-d=ran 1 1 1 0 | processed 1",
  "e-create-d-says=interrupted: promoted create",
  "e-create-e=ran 1 1 1 0 | processed 1",
  "e-create-e-says=interrupted: promoted create",
  "e-refresh-a=ran 1 1 1 0 | processed 1",
  "e-refresh-a-says=interrupted: promoted refresh",
  "e-refresh-b=ran 1 1 1 0 | processed 1",
  "e-refresh-b-says=interrupted: promoted refresh",
  "e-refresh-c=ran 1 1 1 0 | processed 1",
  "e-refresh-c-says=interrupted: promoted refresh",
  "e-refresh-d=ran 1 1 1 0 | processed 1",
  "e-refresh-d-says=interrupted: promoted refresh",
  "e-refresh-e=ran 1 1 1 0 | processed 1",
  "e-refresh-e-says=interrupted: promoted refresh",
  "e-link-existing-a=ran 1 1 1 0 | processed 1",
  "e-link-existing-a-says=interrupted: promoted link-existing",
  "e-link-existing-b=ran 1 1 1 0 | processed 1",
  "e-link-existing-b-says=interrupted: promoted link-existing",
  "e-link-existing-d=ran 1 1 1 0 | processed 1",
  "e-link-existing-d-says=interrupted: promoted link-existing",
  "e-link-existing-e=ran 1 1 1 0 | processed 1",
  "e-link-existing-e-says=interrupted: promoted link-existing",
  "f-poisoned=ran 1 1 1 0 | processed 1",
  "f-poisoned-says=poisoned: failed promotion-application-conflicting-history promotion-application-conflicting-history: catalog.merge-candidate.promotion-planned is not admitted: Application plan requires at least one Catalog Item command.",
  "f-repeated=ran 1 1 1 0 | processed 1",
  "f-repeated-says=repeated: failed promotion-application-conflicting-history promotion-application-conflicting-history: catalog.merge-candidate.promotion-applied is not admitted: Catalog Merge Candidate application is already recorded.",
  "f-misplaced=ran 1 1 1 0 | processed 1",
  "f-misplaced-says=misplaced: failed promotion-application-conflicting-history promotion-application-conflicting-history: catalog.merge-candidate.promotion-planned is not the checkpoint its candidate admits",
  "f-reordered=ran 1 1 1 0 | processed 1",
  "f-reordered-says=reordered: failed promotion-application-conflicting-history promotion-application-conflicting-history: catalog.merge-candidate.promotion-applied is not admitted: Catalog Merge Candidate application requires a bound plan.",
  "f-edited=ran 1 1 1 0 | processed 1",
  "f-edited-says=edited: failed promotion-application-target-history-conflict promotion-application-target-history-conflict: unrelated events follow the bound baseline",
  "g-provider=ran 1 1 1 0 | processed 1",
  "g-provider-says=stopped: failed unexpected-promotion-error Catalog integration promotion is disabled for the configured provider scope.",
  "g-unit=ran 1 1 1 0 | processed 1",
  "g-unit-says=stopped: failed unexpected-promotion-error Catalog integration promotion is disabled for the configured ingestion-unit scope.",
  "g-mode=ran 1 1 1 0 | processed 1",
  "g-mode-says=stopped: failed unexpected-promotion-error Catalog Integration Control Plane read-only mode is active.",
  "g-game=ran 1 1 1 0 | processed 1",
  "g-game-says=stopped: failed unexpected-promotion-error Pokemon production sync requires recorded provider-data signoff and staging UAT evidence.",
  "g-other=ran 1 1 1 0 | processed 1",
  "g-other-says=stopped: promoted create",
  "g-planned=ran 1 1 1 0 | processed 1",
  "g-planned-says=planned: failed unexpected-promotion-error Catalog integration promotion is disabled for the configured provider scope.",
  "h-contextless=ran 1 1 1 0 | processed 1",
  "h-contextless-says=contextless: failed unexpected-promotion-error Catalog Merge Candidate bulk job is missing claim context.",
  "i-killed-0-meanwhile=killed running 1 | contended",
  "i-killed-0=ran 1 1 1 0 | processed 1",
  "i-killed-0-says=killed: promoted create",
  "i-deposed-0-meanwhile=lease lost | deposed running 1",
  "i-deposed-0=ran 1 1 1 0 | processed 1",
  "i-deposed-0-says=deposed: promoted create",
  "i-halted-0-meanwhile=ran 1 1 1 0 | halted queued 0, waiting completed 1",
  "i-halted-0=ran 1 1 1 0 | processed 2",
  "i-halted-0-says=halted: promoted create; waiting: promoted create",
  "i-killed-1-meanwhile=killed running 1 | contended",
  "i-killed-1=ran 1 1 1 0 | processed 1",
  "i-killed-1-says=killed: promoted create",
  "i-deposed-1-meanwhile=lease lost | deposed running 1",
  "i-deposed-1=ran 1 1 1 0 | processed 1",
  "i-deposed-1-says=deposed: promoted create",
  "i-halted-1-meanwhile=ran 1 1 1 0 | halted queued 0, waiting completed 1",
  "i-halted-1=ran 1 1 1 0 | processed 2",
  "i-halted-1-says=halted: promoted create; waiting: promoted create",
  "i-turns-meanwhile=contended",
  "i-turns=ran 1 1 1 0 | processed 1",
  "i-turns-says=turn: promoted create",
  "j-stale-meanwhile=ran 1 0 0 1 | stale queued 1",
  "j-stale-incumbent=processed 0 | stale queued 1",
  "j-stale=ran 1 1 0 0 | processed 1",
  "j-stale-says=stale: skipped-not-eligible Catalog Merge Candidate is stale.",
  "j-ignored-meanwhile=ran 1 0 0 1 | ignored queued 1",
  "j-ignored-incumbent=processed 0 | ignored queued 1",
  "j-ignored=ran 1 1 0 0 | processed 1",
  "j-ignored-says=ignored: skipped-not-eligible Catalog Merge Candidate is rejected.",
  "j-exhausted=ran 1 0 0 1 | processed 1",
  "j-exhausted-says=exhausted: failed unexpected-promotion-error Catalog Merge Candidate bulk review failed. | exhausted failed 5",
  "j-exhausted-says=exhausted: failed unexpected-promotion-error Expected stream version does not match current version. | exhausted failed 5",
  "k-reserved=ran 3 3 3 0 | processed 3",
  "k-reserved-says=committed: promoted create; open: promoted create; unreserved: promoted create",
  "k-unsettled=ran 1 0 0 1 | unsettled queued 1",
  "k-unsettled-incumbent=processed 0 | unsettled queued 1 | ",
  "k-settled-since=ran 1 1 1 0 | processed 1",
  "k-settled-says=unsettled: promoted create",
  "k-settled-says=unsettled: promoted create",
  "k-held=ran 1 1 1 0 | processed 1",
  "k-held-says=held: failed unexpected-promotion-error Owner predicate write pending original terminal settlement. | held failed 5",
  "k-held-says=held: failed unexpected-promotion-error Owner predicate write pending original terminal settlement. | held failed 5",
  "l-cancelled=ran 2 2 2 0 | processed 2",
  "l-cancelled-says=cancelled_1: promoted create; cancelled_3: promoted create",
  "l-cancelled-units=cancelled_1 completed 1, cancelled_2 queued 0, cancelled_3 completed 1",
  "l-malformed=ran 1 1 1 0 | processed 1",
  "l-malformed-says=malformed: failed unexpected-promotion-error Catalog Merge Candidate bulk job itself is malformed: missing promotionApplicationVersion 1",
  "m-bound=ran 1 1 1 0 | processed 1",
  "m-bound-says=bound: promoted create",
  "m-unbound=ran 1 1 1 0 | processed 1",
  "m-unbound-says=unbound: failed unexpected-promotion-error Catalog provider-send window stopped (stale-binding).",
  "n-revoked=ran 1 1 1 0 | processed 1",
  "n-revoked-says=revoked: failed promotion-plan-blocked:promotion-profile-inactive promotion-plan-blocked:promotion-profile-inactive: tcgdex/pokemon-tcg@2026.06.03 has no active Catalog Item promotion version",
  "n-revoked_begun=ran 1 1 1 0 | processed 1",
  "n-revoked_begun-says=revoked_begun: failed promotion-application-profile-revoked promotion-application-profile-revoked: tcgdex@2026.06.03",
  "n-replaced=ran 1 1 1 0 | processed 1",
  "n-replaced-says=replaced: promoted create",
  "n-replaced_begun=ran 1 1 1 0 | processed 1",
  "n-replaced_begun-says=replaced_begun: promoted create",
  "o-magic=ran 12 12 11 0 | processed 12",
  "o-magic-says=absent: promoted create asset-processing-failed; around: promoted create asset-processing-failed; away: promoted create asset-processing-failed; broken: promoted create asset-processing-failed; drawn: promoted create; empty: promoted create asset-processing-failed; jpeg: promoted create; large: promoted create asset-processing-failed; moved: promoted create; reference: skipped-not-eligible reference-only Catalog Merge Candidate has no item-producing member; its members supply provenance and references only.; text: promoted create asset-processing-failed; unavailable: promoted create asset-processing-failed",
  "o-magic-kept=15 asked, 21 kept",
  "o-magic-again=ran 12 12 0 0 | processed 12",
  "o-magic-again-says=absent: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host has no file at the address.; around: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host redirects to an address Catalog does not follow.; away: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host redirects to an address Catalog does not follow.; broken: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its file could not be read as a picture, or not be stored.; drawn: skipped-not-eligible Catalog Merge Candidate application is already complete.; empty: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its file could not be read as a picture, or not be stored.; jpeg: skipped-not-eligible Catalog Merge Candidate application is already complete.; large: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its file is too large.; moved: skipped-not-eligible Catalog Merge Candidate application is already complete.; reference: skipped-not-eligible reference-only Catalog Merge Candidate has no item-producing member; its members supply provenance and references only.; text: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its file could not be read as a picture, or not be stored.; unavailable: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host answered with HTTP 503 instead of a picture.",
  "o-magic-again-kept=11 asked, 0 kept",
  "o-redrawn=ran 2 2 2 0 | processed 2",
  "o-redrawn-says=repainted: promoted refresh; same: promoted refresh",
  "o-redrawn-kept=2 asked, 7 kept",
  "p-pokemon=ran 9 9 9 0 | processed 9",
  "p-pokemon-says=absent: promoted create asset-processing-failed; away: promoted create; broken: failed asset-processing-failed asset-processing-failed: Input buffer contains unsupported image format; denied: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 403 for https://assets.tcgdex.net/en/denied/high.webp.; drawn: promoted create; elsewhere: promoted create; empty: failed asset-processing-failed asset-processing-failed: Input Bit Array is empty; png: failed asset-processing-failed asset-processing-failed: TCGdex high quality asset must be image/webp for https://assets.tcgdex.net/en/png/high.webp.; untyped: promoted create",
  "p-pokemon-kept=8 asked, 14 kept",
  "p-again=ran 1 1 1 0 | processed 1",
  "p-again-says=again: promoted refresh",
  "p-again-kept=1 asked, 0 kept",
  "p-gone=ran 1 1 1 0 | processed 1",
  "p-gone-says=gone: promoted refresh asset-processing-failed",
  "p-gone-kept=1 asked, 0 kept",
  "p-unavailable-first=unavailable queued 1",
  "p-unavailable-first=unavailable queued 1",
  "p-unavailable=ran 1 1 1 0 | processed 1",
  "p-unavailable-says=unavailable: promoted create",
  "p-unavailable-kept=1 asked, 7 kept",
  "p-unanswered=ran 4 4 4 0 | processed 4",
  "p-unanswered-says=busy: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 429 for https://assets.tcgdex.net/en/no_busy/high.webp.; dropped: failed asset-processing-failed asset-processing-failed: fetch failed; late: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 408 for https://assets.tcgdex.net/en/no_late/high.webp.; unavailable: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 503 for https://assets.tcgdex.net/en/no_unavailable/high.webp.",
  "p-unanswered-kept=4 asked, 0 kept",
  "p-stalled=ran 1 1 1 0 | processed 1",
  "p-stalled-says=stalled: failed asset-processing-failed asset-processing-failed: The operation was aborted due to timeout",
  "p-stalled-kept=1 asked, 0 kept",
  "p-later=ran 4 4 2 0 | processed 4",
  "p-later-says=absent: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host has no file at the address.; corrected: promoted create asset-processing-failed; drawn: promoted create; unavailable: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host could not be reached.",
  "p-later-kept=4 asked, 7 kept",
  "p-later-again=ran 4 4 0 0 | processed 4",
  "p-later-again-says=absent: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host has no file at the address.; corrected: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host could not be reached.; drawn: skipped-not-eligible Catalog Merge Candidate application is already complete.; unavailable: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host could not be reached.",
  "p-later-again-kept=3 asked, 0 kept",
  "p-promo=ran 6 6 6 0 | processed 6",
  "p-promo-says=arrived: promoted create asset-processing-failed; corrected: promoted create asset-processing-failed; denied: promoted create asset-processing-failed; named: failed asset-processing-failed asset-processing-failed: TCGdex high quality asset must be image/webp for https://assets.tcgdex.net/en/me/mep/named/high.webp.; unavailable: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 503 for https://assets.tcgdex.net/en/me/mep/unavailable/high.webp.; unsaid: promoted create asset-processing-failed",
  "p-promo-kept=6 asked, 0 kept",
  "p-promo-later=ran 6 6 5 0 | processed 6",
  "p-promo-later-says=arrived: promoted create; corrected: promoted create; denied: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host answered with HTTP 403 instead of a picture.; named: failed asset-processing-failed asset-processing-failed: TCGdex high quality asset must be image/webp for https://assets.tcgdex.net/en/me/mep/named/high.webp.; unavailable: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 503 for https://assets.tcgdex.net/en/me/mep/unavailable/high.webp.; unsaid: promoted create",
  "p-promo-later-kept=6 asked, 21 kept",
  "p-promo-again=ran 6 6 2 0 | processed 6",
  "p-promo-again-says=arrived: skipped-not-eligible Catalog Merge Candidate application is already complete.; corrected: skipped-not-eligible Catalog Merge Candidate application is already complete.; denied: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its host answered with HTTP 403 instead of a picture.; named: failed asset-processing-failed asset-processing-failed: TCGdex high quality asset must be image/webp for https://assets.tcgdex.net/en/me/mep/named/high.webp.; unavailable: failed asset-processing-failed asset-processing-failed: TCGdex asset request failed with 503 for https://assets.tcgdex.net/en/me/mep/unavailable/high.webp.; unsaid: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-promo-again-kept=3 asked, 0 kept",
  "p-elsewhere=ran 3 3 3 0 | processed 3",
  "p-elsewhere-says=drawn: promoted create; page: promoted create asset-processing-failed; unavailable: promoted create asset-processing-failed",
  "p-elsewhere-kept=3 asked, 7 kept",
  "p-finished=ran 7 7 3 0 | processed 7",
  "p-finished-says=both: skipped-not-eligible Catalog Merge Candidate application is already complete.; foil and rarer: promoted create; foil: promoted create; holder: skipped-not-eligible Catalog Merge Candidate application is already complete.; taken: skipped-not-eligible Catalog Merge Candidate application is already complete.; unknown and rarer: promoted create; unknown: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-finished-kept=0 asked, 0 kept",
  "p-finished-again=ran 7 7 0 0 | processed 7",
  "p-finished-again-says=both: skipped-not-eligible Catalog Merge Candidate application is already complete.; foil and rarer: skipped-not-eligible Catalog Merge Candidate application is already complete.; foil: skipped-not-eligible Catalog Merge Candidate application is already complete.; holder: skipped-not-eligible Catalog Merge Candidate application is already complete.; taken: skipped-not-eligible Catalog Merge Candidate application is already complete.; unknown and rarer: skipped-not-eligible Catalog Merge Candidate application is already complete.; unknown: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-finished-again-kept=0 asked, 0 kept",
  "p-finished-back=ran 7 7 2 0 | processed 7",
  "p-finished-back-says=both: skipped-not-eligible Catalog Merge Candidate application is already complete.; foil and rarer: promoted create; foil: promoted create; holder: skipped-not-eligible Catalog Merge Candidate application is already complete.; taken: skipped-not-eligible Catalog Merge Candidate application is already complete.; unknown and rarer: skipped-not-eligible Catalog Merge Candidate application is already complete.; unknown: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-finished-back-kept=0 asked, 0 kept",
  "p-renamed=ran 4 4 2 0 | processed 4",
  "p-renamed-says=corrected and foil: promoted create; corrected: promoted create; the same: skipped-not-eligible Catalog Merge Candidate application is already complete.; titled by an operator: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-renamed-kept=0 asked, 0 kept",
  "p-renamed-corrected=Empoleon > Empoleon LV.X",
  "p-renamed-corrected and foil=Empoleon > Empoleon LV.X",
  "p-renamed-titled by an operator=Empoleon > Empoleon Level X",
  "p-renamed-the same=Empoleon",
  "p-renamed-again=ran 4 4 0 0 | processed 4",
  "p-renamed-again-says=corrected and foil: skipped-not-eligible Catalog Merge Candidate application is already complete.; corrected: skipped-not-eligible Catalog Merge Candidate application is already complete.; the same: skipped-not-eligible Catalog Merge Candidate application is already complete.; titled by an operator: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-renamed-again-kept=0 asked, 0 kept",
  "p-renamed-again-corrected=Empoleon > Empoleon LV.X",
  "p-renamed-again-corrected and foil=Empoleon > Empoleon LV.X",
  "p-renamed-again-titled by an operator=Empoleon > Empoleon Level X",
  "p-renamed-again-the same=Empoleon",
  "p-renamed-back=ran 4 4 2 0 | processed 4",
  "p-renamed-back-says=corrected and foil: promoted create; corrected: promoted create; the same: skipped-not-eligible Catalog Merge Candidate application is already complete.; titled by an operator: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-renamed-back-kept=0 asked, 0 kept",
  "p-renamed-back-corrected=Empoleon > Empoleon LV.X > Empoleon",
  "p-renamed-back-corrected and foil=Empoleon > Empoleon LV.X > Empoleon",
  "p-renamed-back-titled by an operator=Empoleon > Empoleon Level X",
  "p-renamed-back-the same=Empoleon",
  "p-operated=ran 2 2 0 0 | processed 2",
  "p-operated-says=operated magic: skipped-not-eligible Catalog Merge Candidate application is already complete.; operated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-operated-kept=0 asked, 0 kept",
  "p-operated-removed=ran 2 2 0 0 | processed 2",
  "p-operated-removed-says=operated magic: skipped-not-eligible Catalog Merge Candidate application is already complete.; operated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "p-operated-removed-kept=0 asked, 0 kept",
  "p-chosen=ran 4 4 4 0 | processed 4",
  "p-chosen-says=earlier: promoted refresh; given: promoted refresh; removed: promoted refresh; restored: promoted refresh",
  "p-chosen-kept=2 asked, 14 kept",
  "p-halfway=ran 1 1 1 0 | processed 1",
  "p-halfway-says=halfway: promoted refresh",
  "p-halfway-kept=0 asked, 0 kept",
  "p-lorcana=ran 10 10 10 0 | processed 10",
  "p-lorcana-says=absent: failed asset-processing-failed asset-processing-failed: Lorcana image asset request failed with 410 for https://images.scrydex.com/absent.png.; broken: failed asset-processing-failed asset-processing-failed: Input buffer contains unsupported image format; elsewhere: promoted create; moved away: promoted create; moved to its other host: promoted create; moved without end: failed asset-processing-failed asset-processing-failed: A picture address redirected too many times.; moved: promoted create; plain: promoted create; stalled: failed asset-processing-failed asset-processing-failed: The operation was aborted due to timeout; text: failed asset-processing-failed asset-processing-failed: Lorcana image asset response must be an image for https://images.scrydex.com/text.png.",
  "p-lorcana-kept=14 asked, 21 kept",
  "q-unstored=ran 2 2 2 0 | processed 2",
  "q-unstored-says=magic: promoted create asset-processing-failed; pokemon: failed asset-processing-failed asset-processing-failed: Catalog asset storage is required to promote source observation image assets.",
  "q-denied=ran 1 1 1 0 | processed 1",
  "q-denied-says=denied: promoted create asset-processing-failed",
  "q-denied-kept=1 asked, 0 kept",
  "q-words-denied=ran 1 1 1 0 | words: failed asset-processing-failed asset-processing-failed: Catalog asset storage failed (access-denied).",
  "q-words-gone=ran 2 2 2 0 | words: failed asset-processing-failed asset-processing-failed: Catalog asset processing failed.",
  "q-tcgplayer=ran 1 1 1 0 | processed 1",
  "q-tcgplayer-says=barred: promoted create",
  "q-tcgplayer-kept=0 asked, 0 kept",
  "r-uncut=ran 3 3 1 0 | processed 3",
  "r-uncut-says=sourceless: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its file could not be read as a picture, or not be stored.; swapped: skipped-not-eligible asset-processing-failed Catalog Merge Candidate application is already complete; its picture could not be prepared: its file could not be read as a picture, or not be stored.; uncut: promoted create",
  "r-uncut-kept=0 asked, 0 kept",
  "s-killed-meanwhile=killed | killed running 1",
  "s-killed=ran 1 1 1 0 | processed 1",
  "s-killed-says=killed: promoted create",
  "s-killed-kept=1 asked, 7 kept",
  "s-deposed-meanwhile=lease lost | deposed running 1",
  "s-deposed=ran 1 1 1 0 | processed 1",
  "s-deposed-says=deposed: promoted create",
  "s-deposed-kept=1 asked, 7 kept",
  "s-stopped-meanwhile=ran 1 1 1 0 | stopped queued 1",
  "s-stopped=ran 1 1 1 0 | processed 1",
  "s-stopped-says=stopped: promoted create",
  "s-stopped-kept=1 asked, 7 kept",
  "t-free=ran 1 1 1 0 | processed 1",
  "t-free-says=KEY040: promoted create",
  "t-free-sets=ref_scrydex_lorcana_set_key0 set key0 2",
  "t-magic=ran 1 1 1 0 | processed 1",
  "t-magic-says=KEY141: promoted create",
  "t-magic-sets=ref_scrydex_lorcana_set_key1 set lorcana-key1 2, ref_t_magic set key1 1",
  "t-unprojected=ran 1 1 1 0 | processed 1",
  "t-unprojected-says=KEY242: promoted create",
  "t-unprojected-sets=ref_scrydex_lorcana_set_key2 set lorcana-key2 2, ref_t_unprojected expansion key2 1",
  "t-same=ran 1 1 1 0 | processed 1",
  "t-same-says=KEY343: promoted create",
  "t-same-sets=ref_t_same set key3 2",
  "t-gameless=ran 1 1 1 0 | processed 1",
  "t-gameless-says=KEY444: promoted create",
  "t-gameless-sets=ref_t_gameless set key4 2",
  "t-written=ran 1 1 1 0 | processed 1",
  "t-written-says=KEY545: promoted create",
  "t-written-sets=ref_scrydex_lorcana_set_key5 set lorcana-key5 2",
  "t-both=ran 1 1 1 0 | processed 1",
  "t-both-says=KEY646: failed unexpected-promotion-error promotion-reference-set-key-unavailable:set:key6",
  "t-both-sets=ref_t_both_1 set key6 1, ref_t_both_2 expansion lorcana-key6 1",
  "t-open-meanwhile=holds none | holds none",
  "t-open=ran 1 1 1 0 | processed 1",
  "t-open-says=KEYOPEN47: promoted create",
  "t-open-sets=ref_t_open set keyopen 2",
  "t-again=ran 1 1 1 0 | processed 1",
  "t-again-says=KEY151: promoted create",
  "t-again-sets=ref_scrydex_lorcana_set_key1 set lorcana-key1 2, ref_t_magic set key1 1",
  "t-waiting=ran 1 1 1 0 | processed 1",
  "t-waiting-says=KEY852: promoted create",
  "t-waiting-picture-first=ran 1 1 1 0 | waited running 1 | 0 asked",
  "t-waiting-picture=ran 1 1 1 0 | processed 1",
  "t-waiting-picture-says=waited: promoted create",
  "t-waiting-picture-kept=1 asked, 7 kept",
  "t-busy=ran 1 1 1 0 | processed 1",
  "t-busy-says=KEY953: failed unexpected-promotion-error Other sets are being created right now. Try again shortly.",
  "t-busy-sets=",
  "t-applied=ran 1 1 1 0 | processed 1",
  "t-applied-says=READ060: promoted create",
  "t-applied-sets=ref_scrydex_lorcana_set_read0 set read0 2, ref_t_applied set read0 1",
  "t-later=ran 1 1 1 0 | processed 1",
  "t-later-says=READ161: promoted create",
  "t-later-sets=ref_scrydex_lorcana_set_read1 set lorcana-read1 2, ref_t_later set read1 1",
  "t-rebuilt=ran 1 1 1 0 | processed 1",
  "t-rebuilt-says=READ262: promoted create",
  "t-rebuilt-sets=ref_scrydex_lorcana_set_read2 set lorcana-read2 2, ref_t_rebuilt set read2 1",
  "t-crashed=ran 1 1 1 0 | processed 1",
  "t-crashed-says=READ363: promoted create",
  "t-crashed-sets=ref_scrydex_lorcana_set_read3 set lorcana-read3 2, ref_t_crashed set read3 1",
  "t-blocked=ran 1 1 1 0 | processed 1",
  "t-blocked-says=READ464: promoted create",
  "t-blocked-sets=ref_scrydex_lorcana_set_read4 set lorcana-read4 2, ref_t_blocked set read4 1",
  "u-hindered-meanwhile=ran 1 0 0 1 | HINDER54 queued 1",
  "u-hindered=ran 1 1 1 0 | processed 1",
  "u-hindered-says=HINDER54: promoted create",
  "v-left=ran 3 3 3 0 | processed 3",
  "v-left-says=added: promoted create; removed: promoted create; superseded: failed promotion-plan-blocked:no-promotable-member promotion-plan-blocked:no-promotable-member: no approved member has a Catalog Item promotion mapping",
  "w-withdrawn=ran 1 1 0 0 | processed 1",
  "w-withdrawn-says=withdrawn: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "w-withdrawn-kept=1 asked, 7 kept",
  "w-refused=ran 1 1 1 0 | processed 1",
  "w-refused-says=refused_late: failed promotion-application-profile-revoked promotion-application-profile-revoked: tcgdex@2026.06.03",
  "w-refused-kept=1 asked, 7 kept",
  "w-refused-keeps=1 of its events | 1 of its events",
  "w-archived-first=ran 1 0 0 1 | archived queued 1 | 1 of its events",
  "w-archived-incumbent=processed 0 | archived queued 1 | 1 of its events",
  "w-archived=ran 1 1 1 0 | processed 1",
  "w-archived-says=archived: failed promotion-plan-blocked:inactive-target promotion-plan-blocked:inactive-target: cat_source_69b70447461b10be5eba4e722fe2969963ccf029951a722ea88a591699f11fb7",
  "w-archived-kept=1 asked, 0 kept",
  "w-reworded-first=ran 1 0 0 1 | reworded queued 1 | 1 of its events",
  "w-reworded-incumbent=processed 0 | reworded queued 1 | 1 of its events",
  "w-reworded=ran 1 1 1 0 | processed 1",
  "w-reworded-says=reworded: promoted refresh",
  "w-reworded-kept=2 asked, 0 kept",
  "x-names=ran 8 8 3 0 | processed 8",
  "x-names-says=english: skipped-not-eligible Catalog Merge Candidate application is already complete.; incomplete: promoted create; refielded: skipped-not-eligible Catalog Merge Candidate application is already complete.; renamed: promoted create; respelled: skipped-not-eligible Catalog Merge Candidate application is already complete.; retitled: skipped-not-eligible Catalog Merge Candidate application is already complete.; reviewed: skipped-not-eligible Catalog Merge Candidate application is already complete.; templated: promoted create",
  "x-names-kept=0 asked, 0 kept",
  "x-names-renamed=field-value-set, metadata-revised, field-value-set, display-identity-resolved | Synthetic Time Spiral card 251, degraded",
  "x-names-templated=metadata-revised, field-value-set, display-identity-resolved | Synthetic Time Spiral card 252 252, resolved",
  "x-names-incomplete=field-value-set",
  "x-names-retitled=as it was",
  "x-names-refielded=as it was",
  "x-names-reviewed=as it was",
  "x-names-respelled=as it was",
  "x-names-english=as it was",
  "x-names-again=ran 8 8 0 0 | processed 8",
  "x-names-again-says=english: skipped-not-eligible Catalog Merge Candidate application is already complete.; incomplete: skipped-not-eligible Catalog Merge Candidate application is already complete.; refielded: skipped-not-eligible Catalog Merge Candidate application is already complete.; renamed: skipped-not-eligible Catalog Merge Candidate application is already complete.; respelled: skipped-not-eligible Catalog Merge Candidate application is already complete.; retitled: skipped-not-eligible Catalog Merge Candidate application is already complete.; reviewed: skipped-not-eligible Catalog Merge Candidate application is already complete.; templated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "x-names-again-kept=0 asked, 0 kept",
  "y-species=ran 7 7 7 0 | processed 7",
  "y-species-says=linked: promoted link-existing; paired: promoted create; regional: promoted create; settled: promoted create; suffixed: promoted create; trainer: promoted create; translated: promoted create",
  "y-species-settled=Floragato (ニャローテ)",
  "y-species-suffixed=Miraidon ex (ミライドンex)",
  "y-species-paired=as it was",
  "y-species-regional=as it was",
  "y-species-trainer=as it was",
  "y-species-translated=as it was",
  "y-species-linked=as it was",
  "y-nameless=ran 1 1 1 0 | processed 1",
  "y-nameless-says=nameless: promoted create",
  "y-nameless=Floragato (ニャローテ)",
  "y-untitled=ran 1 1 1 0 | processed 1",
  "y-untitled-says=untitled: promoted create",
  "y-untitled=Floragato (ニャローテ)",
  "y-renamed=ran 6 6 4 0 | processed 6",
  "y-renamed-says=accepted: promoted create; added: promoted create; corrected: promoted create; retitled: skipped-not-eligible Catalog Merge Candidate application is already complete.; revoked: promoted create; templated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "y-renamed-added=Floragato (ニャローテ)",
  "y-renamed-retitled=as it was",
  "y-renamed-revoked=Floragato (ニャローテ) > ニャローテ",
  "y-renamed-corrected=Floragato (ニャローテ) > ニャローテ",
  "y-renamed-accepted=Synthetic Trainer (ミカンのまなざし)",
  "y-renamed-templated=Floragato (ニャローテ) > Floragato (ニャローテ 635)",
  "y-renamed-again=ran 6 6 0 0 | processed 6",
  "y-renamed-again-says=accepted: skipped-not-eligible Catalog Merge Candidate application is already complete.; added: skipped-not-eligible Catalog Merge Candidate application is already complete.; corrected: skipped-not-eligible Catalog Merge Candidate application is already complete.; retitled: skipped-not-eligible Catalog Merge Candidate application is already complete.; revoked: skipped-not-eligible Catalog Merge Candidate application is already complete.; templated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "z-incomplete=ran 9 9 9 0 | processed 9",
  "z-incomplete-says=alone: promoted create; cleared: promoted create; disputed: promoted create; given: promoted create; known: promoted create; named: promoted create; restated: promoted create; reviewed: promoted create; stated: promoted create",
  "z-incomplete-known=none",
  "z-incomplete-alone=none",
  "z-incomplete-disputed=none",
  "z-incomplete-reviewed=none",
  "z-incomplete-given=none",
  "z-incomplete-cleared=none",
  "z-incomplete-stated=none",
  "z-incomplete-restated=none",
  "z-incomplete-named=none",
  "z-later=ran 9 9 4 0 | processed 9",
  "z-later-says=alone: skipped-not-eligible Catalog Merge Candidate application is already complete.; cleared: skipped-not-eligible Catalog Merge Candidate application is already complete.; disputed: skipped-not-eligible Catalog Merge Candidate application is already complete.; given: skipped-not-eligible Catalog Merge Candidate application is already complete.; known: promoted create; named: promoted create; restated: promoted create; reviewed: skipped-not-eligible Catalog Merge Candidate application is already complete.; stated: promoted create",
  "z-later-known=Special illustration rare of sv08.5-151",
  "z-later-alone=none",
  "z-later-disputed=none",
  "z-later-reviewed=none",
  "z-later-given=Mine",
  "z-later-cleared=Mine",
  "z-later-stated=Hyper rare",
  "z-later-restated=Illustration rare of sv08.5-152",
  "z-later-named=Illustration rare of sv08.5-152",
  "z-later-named=Palafin ex (イルカマンex)",
  "z-again=ran 9 9 0 0 | processed 9",
  "z-again-says=alone: skipped-not-eligible Catalog Merge Candidate application is already complete.; cleared: skipped-not-eligible Catalog Merge Candidate application is already complete.; disputed: skipped-not-eligible Catalog Merge Candidate application is already complete.; given: skipped-not-eligible Catalog Merge Candidate application is already complete.; known: skipped-not-eligible Catalog Merge Candidate application is already complete.; named: skipped-not-eligible Catalog Merge Candidate application is already complete.; restated: skipped-not-eligible Catalog Merge Candidate application is already complete.; reviewed: skipped-not-eligible Catalog Merge Candidate application is already complete.; stated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "z-restated=ran 9 9 3 0 | processed 9",
  "z-restated-says=alone: skipped-not-eligible Catalog Merge Candidate application is already complete.; cleared: skipped-not-eligible Catalog Merge Candidate application is already complete.; disputed: skipped-not-eligible Catalog Merge Candidate application is already complete.; given: skipped-not-eligible Catalog Merge Candidate application is already complete.; known: promoted create; named: promoted create; restated: promoted create; reviewed: skipped-not-eligible Catalog Merge Candidate application is already complete.; stated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "z-restated-known=Special illustration rare of sv08.5-151 > Hyper rare",
  "z-restated-stated=Hyper rare",
  "z-restated-restated=Illustration rare of sv08.5-152 > Ultra Rare of sv08.5-152",
  "z-first=ran 1 1 1 0 | processed 1",
  "z-first-says=first: promoted create",
  "z-first=Special illustration rare of sv08.5-151",
  "z-title-first=Palafin ex (イルカマンex)",
  "z-stopped=ran 1 1 1 0 | processed 1",
  "z-stopped-says=stopped: promoted create",
  "z-stopped=Special illustration rare of sv08.5-151",
  "z-learned=ran 3 3 3 0 | processed 3",
  "z-learned-says=foil and then rated: promoted create; rated and foil: promoted create; rated: promoted create",
  "z-learned-kept=0 asked, 0 kept",
  "z-learned-rated=ACE SPEC Rare",
  "z-learned-rated and foil=ACE SPEC Rare",
  "z-learned-foil and then rated=none",
  "z-stated=ran 3 3 1 0 | processed 3",
  "z-stated-says=foil and then rated: promoted create; rated and foil: skipped-not-eligible Catalog Merge Candidate application is already complete.; rated: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "z-stated-kept=0 asked, 0 kept",
  "z-stated-rated=ACE SPEC Rare",
  "z-stated-rated and foil=ACE SPEC Rare",
  "z-stated-foil and then rated=ACE SPEC Rare",
];
