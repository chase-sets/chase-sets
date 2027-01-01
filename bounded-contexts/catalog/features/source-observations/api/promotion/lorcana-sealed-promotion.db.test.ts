import { expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createPostgresProjectionStore } from "@chase-sets/event-core-postgres";
import {
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
} from "../../../catalog-items/domain/domain";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateEvent,
} from "../../domain/catalog-merge-candidate";
import { applyCatalogMergeCandidatePromotion, loadCandidateApplication } from "./catalog-merge-candidate-application";
import { createPostgresPromotionTargetExclusion } from "./promotion-target-exclusion";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../governance/catalog-integration-rollout-controls";
import { catalogMergeCandidateStreamId } from "../source-observation-stream-identity";
import { createCatalogProviderIntegrationProfileVersionStore } from "../providers/provider-integration-profile-store";
import {
  TCGPLAYER_LORCANA_SEALED_PRODUCT_PROFILE_VERSION,
  TCGPLAYER_LORCANA_SEALED_PRODUCT_PRIOR_PROFILE_VERSION,
} from "../providers/tcgplayer/executable-mapping-contract";
import { describeDb, useOperatorSessionDatabase } from "../../../operator-session/tests/db-fixture";
import { composeSealedProducts, acceptSealedMapping } from "../../../operator-session/tests/sealed-product-db-fixture";
import { salvage, sealedPost } from "../../../operator-session/tests/sealed-product-observation-fixture";
import { seedProductMeasureProfiles } from "../../../product-measures/api/seed";
import { itemProductsSql } from "../../../product-measures/read-model/item-products.test-support";
import type { CatalogServices } from "../../../../support/authoring-support/services";
import { testContext } from "../../../operator-session/tests/set-name-observation-fixture";

describeDb("TCGplayer Lorcana sealed promotion", () => {
  const db = useOperatorSessionDatabase("lorcana_sealed_promotion");

  it.each(["current", "prior"])(
    "applies the %s version's promotion eligibility to a real merge candidate",
    async (version) => {
      const pool = db();
      const { post, services, store } = await composeSealedProducts(pool);
      const entry = salvage.cases.find(
        (candidate) => candidate.unitKey === "tcgplayer:lorcana:sealed-product:source-observation-import",
      )!;
      const profiles = createCatalogProviderIntegrationProfileVersionStore(pool);
      if (version === "prior") {
        await profiles.activateProfileVersion("tcgplayer", TCGPLAYER_LORCANA_SEALED_PRODUCT_PRIOR_PROFILE_VERSION, {
          ingestionUnitKey: entry.unitKey,
        });
      }
      await acceptSealedMapping(pool, entry.unitKey, entry.detail.setName, entry.detail.productLineId);
      const response = await post({ ...sealedPost(), products: [entry.detail] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ candidateCount: 1, exclusions: [] });
      const candidates = await pool.query<{ stream_id: string }>(
        "SELECT stream_id FROM event_store_events WHERE event_type = 'catalog.merge-candidate.created'",
      );
      expect(candidates.rows).toHaveLength(1);
      const candidateId = candidates.rows[0]!.stream_id.slice("catalog.merge-candidate-".length);
      const before = await loadCandidateApplication(store, candidateId);
      if (version === "current") {
        expect(before.state.snapshot?.proposedCatalogItemFacts.productForm).toBe("booster-box");
      }
      expect(before.state.snapshot?.membership[0]?.sourceProfileVersion).toBe(
        version === "prior"
          ? TCGPLAYER_LORCANA_SEALED_PRODUCT_PRIOR_PROFILE_VERSION
          : TCGPLAYER_LORCANA_SEALED_PRODUCT_PROFILE_VERSION,
      );
      if (version === "prior") await profiles.seedProfileVersions();
      const commands = createAggregateCommandHandler({
        eventStore: store,
        codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
        initialState: () => initialCatalogMergeCandidateState,
        evolve: evolveCatalogMergeCandidate,
        decide: decideCatalogMergeCandidate,
      });
      const apply = () =>
        applyCatalogMergeCandidatePromotion(
          {
            deps: {
              db: pool,
              eventStore: store,
              checkpointStore: createPostgresProjectionStore({ db: pool }),
              promotionTargetExclusion: createPostgresPromotionTargetExclusion({ pool, eventStore: store }),
            },
            referenceData: services.referenceData,
            profileVersions: services.providerIntegrationProfiles,
            rolloutControlPolicy: createCatalogIntegrationRolloutControlPolicyFromEnv({}),
            applyCandidateCommandAtVersion: async ({ candidateId, command, expectedVersion, context }) =>
              (
                await commands.commandHandler({
                  streamId: catalogMergeCandidateStreamId(candidateId),
                  command,
                  expectedVersion,
                  context,
                })
              ).state,
          },
          {
            candidateId,
            jobId: "job_lorcana_sealed",
            unitId: candidateId,
            approvalReason: "Reviewed synthetic Lorcana sealed product.",
            context: testContext,
          },
        );
      if (version === "prior") {
        await expect(apply()).rejects.toMatchObject({ code: "promotion-application-profile-revoked" });
        expect(await loadCandidateApplication(store, candidateId)).toEqual(before);
        expect(
          (await pool.query("SELECT event_id FROM event_store_events WHERE stream_id LIKE 'catalog.item-%'")).rows,
        ).toEqual([]);
        return;
      }
      const result = await apply();
      expect(result).toMatchObject({ status: "promoted", appliedMode: "create" });
      const item = (await readCompleteStream(store, { streamId: `catalog.item-${result.appliedCatalogItemId}` }))
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState);
      expect(item).toMatchObject({
        status: "draft",
        blueprintId: catalogSeedIds.blueprints.lorcanaSealedProduct,
        categoryIds: [catalogSeedIds.categories.lorcanaSealedProducts],
      });
      expect(item.externalCatalogItemReferences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ providerKey: "tcgplayer", externalKey: `product:${entry.detail.productId}` }),
        ]),
      );
      expect(item.fieldValues).toEqual(
        expect.arrayContaining([{ fieldId: catalogSeedIds.fields.sealedProductForm, value: "booster-box" }]),
      );

      // Without a measure the box could be neither listed nor packed.
      await seedProductMeasureProfiles(services as unknown as CatalogServices);
      const itemId = result.appliedCatalogItemId!;
      const measures = async () =>
        (await pool.query<{ measure_snapshot: unknown }>(itemProductsSql, [itemId])).rows.map(
          (row) => row.measure_snapshot,
        );
      await pool.query(
        `INSERT INTO catalog_items (catalog_item_id, status, blueprint_id, category_ids, field_values)
         VALUES ($1, 'active', $2, $3::jsonb, $4::jsonb)
         ON CONFLICT (catalog_item_id) DO UPDATE SET blueprint_id = EXCLUDED.blueprint_id,
           category_ids = EXCLUDED.category_ids, field_values = EXCLUDED.field_values`,
        [itemId, item.blueprintId, JSON.stringify(item.categoryIds), JSON.stringify(item.fieldValues)],
      );
      await services.productMeasures.resolveCatalogItemMeasures(itemId);
      expect(await measures()).toEqual([
        expect.objectContaining({ measureVersion: "lorcana-booster-box:v1", unitWeightOunces: 27 }),
      ]);
      await pool.query(
        "UPDATE catalog_items SET field_values = replace(field_values::text, 'booster-box', 'sealed-product')::jsonb WHERE catalog_item_id = $1",
        [itemId],
      );
      await services.productMeasures.resolveCatalogItemMeasures(itemId);
      expect(await measures()).toEqual([]);
    },
  );
});
