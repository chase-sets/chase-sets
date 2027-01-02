import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { CatalogItemId, ReferenceRecordId } from "../../../ids";
import type { ProductAssetSet } from "../../../support/runtime-support/product-assets";
import { buildCatalogAliasCandidate, type CatalogAliasCandidate } from "../../alias-equivalence/domain/alias";
import { catalogAliasStreamId } from "../../alias-equivalence/domain/domain";
import { magicObservation } from "../tests/magic-provider-role-fixture";
import tcgdexCard from "./__fixtures__/tcgdex/normal.json";
import {
  all,
  asked,
  configuration,
  drained,
  JOBS,
  moving,
  others,
  UNITS,
  until,
  worked,
  type Answer,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { unitKeyForCatalogProviderProfileVersion } from "./governance/catalog-integration-impact-analysis";
import { sourceObservationTargetId } from "./promotion/promotion-target-identity";
import type { CatalogProviderSourceObservationInput } from "./promotion/provider-source-observation-normalizer";
import { AT, drawn, english, promoting, type Identity } from "./promotion-jobs-native-runner-parity.test-support";
import { sourceObservationStreamId } from "./source-observation-stream-identity";
import { tcgdexPokemonCardSourceObservationMappingContract } from "./tcgdex-executable-mapping-contract";

const config = configuration();
/** The checked-in record of each other provider, and the version of the profile that maps it. */
const mapping = (providerKey: string, profileKey: string, profileVersion: string) =>
  ({ providerKey, profileKey, profileVersion }) as Identity;
const CARDS = {
  "scryfall-card-print": mapping("scryfall", "mtg-card-print-reference-data", "2026.06.19"),
  "tcgplayer-mtg-sealed-product": mapping("tcgplayer", "mtg-sealed-product-sku", "2026.06.19"),
  "scrydex-one-piece-card-print": mapping("scrydex", "one-piece-card-print-source-observation", "2026.06.22"),
  "scrydex-one-piece-sealed-product": mapping("scrydex", "one-piece-sealed-product-source-observation", "2026.06.22"),
  "scrydex-lorcana-card-print": mapping("scrydex", "lorcana-card-print-source-observation", "2026.06.23"),
  "lorcanajson-card-reference": mapping("lorcanajson", "lorcana-card-reference-data", "2026.06.23"),
  "tcgplayer-lorcana-sealed-product": mapping("tcgplayer", "lorcana-sealed-product-sku", "2026.11.15"),
  "tcgplayer-pokemon-sealed-product": mapping("tcgplayer", "pokemon-sealed-product-sku", "2026.07.13"),
  "ygojson-yugioh-sealed-product-reference-data": mapping(
    "ygojson",
    "yugioh-sealed-product-reference-data",
    "2026.12.16",
  ),
} as const;
const SETS = {
  "mtgjson-set-reference": mapping("mtgjson", "mtg-set-reference-data", "2026.06.19"),
  "scrydex-lorcana-set-reference": mapping("scrydex", "lorcana-set-reference-data", "2026.06.23"),
  "lorcanajson-set-reference": mapping("lorcanajson", "lorcana-set-reference-data", "2026.06.23"),
  "lorcast-set-reference": mapping("lorcast", "lorcana-set-reference-data", "2026.06.23"),
  "scrydex-one-piece-set-reference": mapping("scrydex", "one-piece-set-reference-data", "2026.06.22"),
  "ygoprodeck-yugioh-set-reference": mapping("ygoprodeck", "yugioh-set-reference-data", "2026.10.18"),
  "ygojson-yugioh-set-reference-data": mapping("ygojson", "yugioh-set-reference-data", "2026.10.25"),
} as const;
/** Records that support other ones and become nothing by themselves. */
const SUPPORT = {
  "ygoprodeck-yugioh-card-print": mapping("ygoprodeck", "yugioh-card-print-reference-data", "2026.12.23"),
  "tcgplayer-mtg-single-card": mapping("tcgplayer", "mtg-single-card-product-sku", "2026.06.19"),
  "mtgjson-card-reference": mapping("mtgjson", "mtg-card-reference-data", "2026.06.19"),
  "scryfall-image-evidence": mapping("scryfall", "mtg-card-image-evidence", "2026.06.19"),
} as const;

it.skipIf(!config)(
  "promotes observations natively with the incumbent's Items, sets, other names, refusals, appended events, saved progress and results",
  async () => {
    if (!config) throw new Error("missing catalog bulk review jobs fixture");
    const receipts = await promoting(
      config,
      async ({
        native,
        control,
        inc,
        otherControl,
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
        mapped,
        pokemon,
        lorcana,
        labels,
        interrupted,
        planOfBefore,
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
        const profile = tcgdexPokemonCardSourceObservationMappingContract;
        const fixture = async (name: string, identity: Identity) => {
          const file = new URL(`./__fixtures__/${name}/normal.json`, import.meta.url);
          // Its picture is where the provider keeps them.
          const text = (await readFile(file, "utf8")).replaceAll(
            "https://images.example/",
            "https://images.scrydex.com/",
          );
          const said = JSON.parse(text) as Record<string, unknown>;
          // An import looks up what Catalog calls the options of a product before it maps the record.
          const products = said.externalProductReferences as
            | readonly { selectedOptions?: readonly { dimensionKey: string; optionKey: string }[] }[]
            | undefined;
          if (products)
            said.externalProductReferences = products.map(({ selectedOptions = [], ...product }) => ({
              ...product,
              selectedOptions: selectedOptions.map(({ dimensionKey, optionKey }) => ({
                dimensionId: "dim_" + dimensionKey,
                optionId: "opt_" + optionKey,
              })),
            }));
          const id = await mapped(identity, said);
          labels.set(id, name);
          return id;
        };
        const fixtures = async (of: Readonly<Record<string, Identity>>) => {
          const ids: string[] = [];
          for (const [name, identity] of Object.entries(of)) ids.push(await fixture(name, identity));
          return ids;
        };
        /** What the provider says of a card since. */
        const revised = (id: string, number: string, illustrator: string, given: Record<string, unknown> = {}) =>
          pokemon(id, number, {
            card: { ...tcgdexCard.card, localId: number, illustrator },
            catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: "sv01-" + number, revision: illustrator },
            ...given,
          });
        /** References to what TCGplayer calls the cards of these observations. */
        const same = (...ids: readonly string[]) => ({
          externalCatalogItemReferences: ids.map((id) => ({
            providerKey: "tcgplayer",
            externalKey: "product:synthetic-" + id,
          })),
        });
        /** A Magic card of the checked-in fixture's set, without a picture. */
        const magic = (number: string, given: Record<string, unknown> = {}) => {
          const own = magicObservation("scryfall-card-print", { collectorNumber: number });
          const normalized = { ...own.normalized, imageUrls: [], ...same("magic-" + number), ...given };
          return keep({ ...own, normalized: normalized as unknown as typeof own.normalized });
        };
        const itemOf = (id: string) => sourceObservationTargetId(id) as CatalogItemId;
        const item = (id: string) => "catalog.item-" + id;
        const submit = async (ids: readonly string[], asDraft = false, by = services) => {
          await project();
          const { jobId } = await by.sourceObservations.enqueueBulkReviewJob({
            action: "promote",
            observationIds: ids,
            promoteAsDraft: asDraft,
            context: asked,
          });
          return jobId;
        };
        const NOW = "current-active-profile";
        const ORIGINAL = "original-source-profile";
        /** A job that brings observations up to date with a version of their profile. */
        const reapply = async (ids: readonly string[], mode: typeof NOW | typeof ORIGINAL = NOW, by = services) => {
          await project();
          const { jobId } = await by.sourceObservations.enqueueBulkReviewJob({
            action: "reapply",
            observationIds: ids,
            reapplyProfileMode: mode,
            context: asked,
          });
          return jobId;
        };
        /** Has a job, its units or both say something else, or nothing of it. */
        const resay = async (job: string, said: JsonObject, tables: readonly string[] = [JOBS, UNITS]) => {
          for (const table of tables)
            await inc.query(`UPDATE ${table} SET payload=payload||$2::jsonb WHERE job_id=$1`, [
              job,
              JSON.stringify(said),
            ]);
        };
        /** A promotion that no job asked for. */
        const promoted = async (observationId: string, by = services) => {
          const { catalogItemId } = await by.sourceObservations.promoteObservation({ observationId, context: others });
          await project();
          return catalogItemId!;
        };
        /** One that ended at a point of it. */
        const broken = (observationId: string, point: Parameters<typeof interrupted>[0]) =>
          expect(interrupted(point).promoteObservation({ observationId, context: others })).rejects.toThrow(
            "Lost lease",
          );
        /** Nothing says any more what promotions bound, as for Items of the time before they said it. */
        const unbound = async () => {
          for (const table of ["event_store_events", "event_store_streams"])
            await plainly(`DELETE FROM ${table} WHERE stream_id LIKE 'catalog.promotion-target-%'`);
        };
        const onItem = (id: string, command: Parameters<typeof services.items.commandHandler>[0]["command"]) =>
          services.items.commandHandler({ streamId: item(id), command, context: others });
        const retitled = (id: string) =>
          onItem(id, {
            type: "ReviseCatalogItemMetadata",
            languageCode: "en",
            title: english("Theirs"),
            subtitle: english(""),
            description: english(""),
          });
        const onObservation = (
          id: string,
          command: Parameters<typeof services.sourceObservations.commandHandler>[0]["command"],
        ) =>
          services.sourceObservations.commandHandler({
            streamId: sourceObservationStreamId(id),
            command,
            context: others,
          });
        /** What the stream of an observation recorded last. */
        const recordOf = async (id: string) => {
          const [row] = await all(
            inc,
            "SELECT payload FROM event_store_events WHERE stream_id=$1 AND event_type IN ('catalog.source-observation.recorded','catalog.source-observation.changed','catalog.source-observation.refreshed') ORDER BY stream_version DESC LIMIT 1",
            [sourceObservationStreamId(id)],
          );
          return row!.payload as unknown as CatalogProviderSourceObservationInput;
        };
        /** A One Piece set that a provider calls by this code. */
        const setOf = async (code: string, setName = "Set " + code) => {
          const name = "scrydex-one-piece-set-reference";
          const file = new URL(`./__fixtures__/${name}/normal.json`, import.meta.url);
          const { expansion, ...rest } = JSON.parse(await readFile(file, "utf8")) as { expansion: object };
          const id = await mapped(SETS[name], {
            ...rest,
            expansion: { ...expansion, id: code, code, name: setName },
          });
          labels.set(id, code);
          return id;
        };
        const png = { type: "image/png" };
        const webp = { type: "image/webp" };
        const garbage = Buffer.from("not a picture");
        /** Pictures of a card that are not on a host that Catalog knows as the provider's. */
        const strange = "https://images.fixture.invalid/card.png";
        const elsewhere = { imageBaseUrl: "https://images.fixture.invalid/card", sourceImageUrls: [strange] };

        const cases: Readonly<Record<string, () => Promise<void>>> = {
          async "a: Items of every kind"() {
            const ids = [await pokemon("obs_pokemon", "1"), ...(await fixtures(CARDS))];
            await both("a-items", await submit(ids), { hashes: true });
            await both("a-items-drafts", await submit(ids, true), { hashes: true });
            await both("a-items-again", await submit(ids), { hashes: true });
          },

          async "b: sets, and what becomes nothing by itself"() {
            const ids = await fixtures(SETS);
            await both("b-sets", await submit(ids), { hashes: true });
            await both("b-sets-again", await submit(ids), { hashes: true });
            const boxed = "ygojson-yugioh-sealed-product-reference-data";
            await both("b-boxed", await submit([await fixture(boxed, CARDS[boxed])]), { hashes: true });
            await both("b-support", await submit(await fixtures(SUPPORT)));
          },

          async "c: Items that Catalog has"() {
            for (const [id, number] of [
              ["obs_first", "20"],
              ["obs_changed", "21"],
              ["obs_lagging", "22"],
              ["obs_edited", "23"],
              ["obs_repeated", "24"],
            ] as const) {
              await pokemon(id, number);
              await promoted(id);
            }
            const ids = [
              await pokemon("obs_same", "20", same("obs_first")),
              await pokemon("obs_alike", "20", same()),
              await pokemon("obs_other_card", "25", same("obs_first")),
              await revised("obs_changed", "21", "Another"),
              await revised("obs_lagging", "22", "Another"),
              await revised("obs_edited", "23", "Another"),
              "obs_repeated",
              await pokemon("obs_two", "26", same("obs_two", "obs_first")),
              await pokemon("obs_neighbour", "27"),
              await pokemon("obs_next", "27", same("obs_neighbour")),
            ];
            await retitled(itemOf("obs_edited"));
            const job = await submit(ids);
            await inc.query("DELETE FROM catalog_items WHERE catalog_item_id=$1", [itemOf("obs_lagging")]);
            await both("c-existing", job);
            // A card is looked for among the drafts of others too, and one Item of it is taken up.
            await pokemon("obs_doubled", "28");
            const doubled = await promoted("obs_doubled");
            const twins = await submit([await pokemon("obs_twin", "28", same())]);
            await inc.query(
              `INSERT INTO catalog_items SELECT (jsonb_populate_record(item,'{"catalog_item_id":"itm_twin"}')).* FROM catalog_items item
                WHERE catalog_item_id=$1`,
              [doubled],
            );
            await both("c-twins", twins);
          },

          async "d: observations that cannot be promoted"() {
            for (const [id, number] of [
              ["obs_archived", "30"],
              ["obs_itemless", "31"],
              ["obs_itemless_since", "32"],
              ["obs_holder", "33"],
              ["obs_other_holder", "34"],
            ] as const) {
              await pokemon(id, number);
              await promoted(id);
            }
            await onItem(itemOf("obs_archived"), { type: "ArchiveCatalogItem" });
            await pokemon("obs_rejected", "35");
            await onObservation("obs_rejected", { type: "RejectSourceObservation", reason: "No." });
            await pokemon("obs_deferred", "36");
            await onObservation("obs_deferred", { type: "DeferSourceObservation", reason: "Later.", deferredAt: AT });
            await pokemon("obs_outdated", "37");
            await pokemon("obs_revoked", "38");
            const options = (id: string, optionKey: string) => ({
              externalProductReferences: [
                {
                  providerKey: "tcgplayer",
                  externalKey: "sku:synthetic",
                  selectedOptions: [{ dimensionId: "dim_" + id, optionId: optionKey }],
                },
              ],
            });
            await pokemon("obs_optioned", "39", options("a", "one"));
            await promoted("obs_optioned");
            const ids = [
              await revised("obs_archived", "30", "Another"),
              await revised("obs_itemless", "31", "Another"),
              "obs_itemless_since",
              "obs_rejected",
              "obs_deferred",
              "obs_outdated",
              "obs_unknown",
              "obs_blank",
              await pokemon("obs_ambiguous", "40", same("obs_holder", "obs_other_holder")),
              await pokemon("obs_reoptioned", "39", { ...same("obs_optioned"), ...options("a", "two") }),
              await pokemon("obs_foreign", "33", { ...same("obs_holder"), languageCode: "ja" }),
              await magic("901", { cardNumber: " ", setCode: "" }),
              await magic("902", { rarity: null }),
              await magic("903", { setName: "" }),
            ];
            const job = await submit(ids);
            await inc.query(
              `UPDATE ${UNITS} SET payload='{"observationId":" "}' WHERE job_id=$1 AND unit_id='obs_blank'`,
              [job],
            );
            await inc.query(
              "UPDATE catalog_source_observations SET promoted_catalog_item_id=NULL WHERE observation_id=ANY($1)",
              [["obs_itemless", "obs_itemless_since"]],
            );
            await inc.query(
              "UPDATE catalog_source_observations SET external_key='another' WHERE observation_id='obs_outdated'",
            );
            await both("d-refused", job);
          },

          async "e: what the incumbent began and either finishes"() {
            const points = {
              held: { held: true },
              planned: { commands: 0 },
              begun: { commands: 1 },
              half: { commands: 7 },
              written: { before: "source-observation.promoted" },
            } as const;
            for (const [at, [name, point]] of Object.entries(points).entries()) {
              const created = await pokemon("obs_created_" + name, "5" + at);
              await broken(created, point);
              const refreshed = await pokemon("obs_refreshed_" + name, "6" + at);
              await promoted(refreshed);
              await revised(refreshed, "6" + at, "Another");
              await broken(refreshed, point);
              await promoted(await pokemon("obs_owner_" + name, "7" + at));
              const joining = await pokemon("obs_joining_" + name, "7" + at, {
                ...same("obs_owner_" + name),
                card: { ...tcgdexCard.card, localId: "7" + at, illustrator: "Another" },
              });
              await broken(joining, point);
              await both("e-" + name, await submit([created, refreshed, joining]));
            }
            // What was planned is not what the provider says since, or not what the Item holds since.
            const resaid = await pokemon("obs_resaid", "55");
            await broken(resaid, { commands: 0 });
            await revised(resaid, "55", "Another");
            const half = await pokemon("obs_half_resaid", "56");
            await broken(half, { commands: 7 });
            await revised(half, "56", "Another");
            const taken = await pokemon("obs_taken", "57");
            await broken(taken, { commands: 7 });
            await retitled(itemOf(taken));
            await both("e-changed-since", await submit([resaid, half, taken]));
            const set = await setOf("QE0");
            const reset = await setOf("QE1");
            await services.sourceObservations.promoteObservation({ observationId: reset, context: others });
            await project();
            await setOf("QE1", "Another");
            for (const id of [set, reset]) await broken(id, { before: "source-observation.reference-promoted" });
            await both("e-sets", await submit([set, reset]), { hashes: true });
          },

          async "f: Items of the time before promotions said what they bind"() {
            const old: string[] = [];
            const incoming: string[] = [];
            for (const [at, commands] of [1, 7, 13, 14, 15].entries()) {
              old.push(await pokemon("obs_old_" + commands, "8" + at));
              await broken(old.at(-1)!, commands === 15 ? { before: "source-observation.promoted" } : { commands });
              incoming.push(await pokemon("obs_incoming_" + commands, "8" + at, same(old.at(-1)!)));
            }
            const changed = await pokemon("obs_old_changed", "85");
            await promoted(changed);
            await revised(changed, "85", "Another");
            const refreshed = await pokemon("obs_old_refreshed", "86");
            await promoted(refreshed);
            await revised(refreshed, "86", "Another");
            await promoted(refreshed);
            const edited = await pokemon("obs_old_edited", "87");
            await promoted(edited);
            await retitled(itemOf(edited));
            const misprinted = await pokemon("obs_old_misprinted", "88");
            await broken(misprinted, { before: "source-observation.promoted" });
            await onObservation(misprinted, {
              type: "PromoteSourceObservation",
              catalogItemId: itemOf(misprinted),
              promotedAt: AT,
              promotionProfileKey: profile.profileKey,
              promotionProfileVersion: profile.profileVersion,
              promotionPlanFingerprint: "f".repeat(64),
            });
            const mismapped = await pokemon("obs_old_mismapped", "89");
            await promoted(mismapped);
            await onObservation(mismapped, {
              type: "RecordSourceObservation",
              ...(await recordOf(mismapped)),
              sourceMappingFingerprint: "f".repeat(64),
            });
            for (const [id, number] of [
              [changed, "85"],
              [refreshed, "86"],
              [edited, "87"],
              [misprinted, "88"],
              [mismapped, "89"],
            ] as const)
              incoming.push(await pokemon(id + "_too", number, same(id)));
            await unbound();
            await both("f-incoming", await submit(incoming));
            await both("f-own", await submit([...old, changed, refreshed, edited, misprinted, mismapped]));
          },

          async "g: promotions that are stopped"() {
            await pokemon("obs_stopped", "90");
            const unit = unitKeyForCatalogProviderProfileVersion(await version(profile));
            for (const [tag, settings] of [
              ["provider", { CATALOG_INTEGRATION_PROMOTION_DISABLED: "tcgdex" }],
              ["unit", { CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED: unit }],
              ["mode", { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only" }],
              ["game", { DEPLOYMENT_ENVIRONMENT: "production", CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "open" }],
              ["other", { CATALOG_INTEGRATION_PROMOTION_DISABLED: "scryfall" }],
            ] as const)
              await both("g-" + tag, await submit(["obs_stopped", "obs_nowhere"]), { settings });
          },

          async "h: how a job says what it wants"() {
            const contextless = await submit([await pokemon("obs_contextless", "91")]);
            await inc.query(`UPDATE ${JOBS} SET event_context=NULL WHERE job_id=$1`, [contextless]);
            await both("h-contextless", contextless);
            // Whether an Item may stay a draft is said by its unit, and by the job of an earlier release.
            for (const [tag, ofJob, ofUnit] of [
              ["job", true, null],
              ["unit", false, true],
              ["neither", true, false],
            ] as const) {
              const job = await submit([await magic("95" + tag.length, { rarity: null })], ofJob);
              await inc.query(
                `UPDATE ${UNITS} SET payload=${ofUnit === null ? "payload-'promoteAsDraft'" : `payload||'{"promoteAsDraft":${ofUnit}}'`} WHERE job_id=$1`,
                [job],
              );
              await both("h-draft-" + tag, job, { hashes: true });
            }
          },

          async "i: workers that die, stop or lose their lease, and two at once"() {
            for (const [number, step] of ["catalog-item.created", "source-observation.promoted"].entries()) {
              const killed = await submit([await pokemon("obs_killed_" + number, "10" + number)]);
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
              const deposed = await submit([await pokemon("obs_deposed_" + number, "11" + number)]);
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
              const halted = await submit([
                await pokemon("obs_halted_" + number, "12" + number),
                await pokemon("obs_waiting_" + number, "13" + number),
              ]);
              await both(`i-halted-${number}`, halted, {
                async meanwhile() {
                  await at(step, 1);
                  const stopping = start();
                  await until("a step under way", asleep);
                  stopping.stop();
                  note(`i-halted-${number}-meanwhile`, await stopping.receipt(), await unitStates(native, halted));
                  await unhinder([native]);
                  return worked(() => probe());
                },
              });
            }
            const turns = await submit([await pokemon("obs_turn", "140")]);
            await both("i-turns", turns, {
              async meanwhile() {
                await at("catalog-item.created", 1);
                const turn = start();
                await until("a step under way", asleep);
                note("i-turns-meanwhile", await probe({ owner: "another-worker" }));
                const receipt = await turn.receipt();
                await unhinder([native]);
                return receipt;
              },
            });
          },

          async "j: observations that others change, and a database that refuses"() {
            const theirs = (id: string, type: string, payload: JsonObject) =>
              moving(sourceObservationStreamId(id), "catalog.source-observation." + type, payload, "evt_theirs_" + id);
            const rejected = await submit([await pokemon("obs_theirs", "150")]);
            const rejects = theirs("obs_theirs", "rejected", { reason: "Theirs." });
            await both("j-rejected", rejected, {
              async meanwhile() {
                const receipt = await against(native, ...rejects, () => probe());
                note("j-rejected-meanwhile", receipt, await unitStates(native, rejected));
                await lapse();
                return worked(() => probe());
              },
              theirs: () => against(inc, ...rejects, incumbent),
            });
            // One that somebody else promoted before a unit gave it up counts as promoted.
            await pokemon("obs_recovered", "151");
            const recovered = await submit(["obs_recovered"]);
            const recovering = async (db: PgTransactionalPool, pass: () => Promise<string>) => {
              await hinder(
                `IF NEW.event_type='catalog.catalog-item.created' THEN PERFORM pg_sleep(1); RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'; END IF`,
                [db],
              );
              const running = pass();
              await until("a step under way", asleep);
              await db.query(
                "UPDATE catalog_source_observations SET status='promoted',promoted_catalog_item_id='itm_theirs' WHERE observation_id='obs_recovered'",
              );
              const receipt = await running;
              await unhinder([db]);
              return receipt;
            };
            await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [recovered]);
            await both("j-recovered", recovered, {
              meanwhile: () => recovering(native, () => probe()),
              theirs: () => recovering(inc, incumbent),
            });
            const hindered = await submit([await pokemon("obs_hindered", "152")]);
            await both("j-hindered", hindered, {
              async meanwhile() {
                await hinder(
                  "IF NEW.event_type='catalog.catalog-item.created' THEN RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'; END IF",
                  [native],
                );
                note("j-hindered-meanwhile", await probe(), await unitStates(native, hindered));
                await unhinder([native]);
                await lapse();
                return worked(() => probe());
              },
            });
          },

          async "k: reserved categories"() {
            const ids = [
              await pokemon("obs_open", "160"),
              await pokemon("obs_committed", "161"),
              await pokemon("obs_unreserved", "162"),
            ];
            await reserve(itemOf("obs_open"), "open", "OPEN");
            await reserve(itemOf("obs_committed"), "committed", "COMMITTED");
            await both("k-reserved", await submit(ids));
            const unsettled = await submit([await pokemon("obs_unsettled", "163")]);
            const settle = await reserve(itemOf("obs_unsettled"), "unsettled");
            await copy();
            note("k-unsettled", await probe(), await unitStates(native, unsettled));
            note(
              "k-unsettled-incumbent",
              await incumbent(),
              await unitStates(inc, unsettled),
              await outcomes(inc, unsettled),
            );
            await settle("COMMITTED");
            await lapse();
            note("k-settled-since", await worked(() => probe()), await outcomes(native, unsettled));
          },

          async "m: provider send windows"() {
            const windowed = servicesUnder({
              CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true",
              DEPLOYMENT_ENVIRONMENT: "staging",
            });
            for (const [number, tag] of ["bound", "unbound"].entries()) {
              const job = await submit([await pokemon("obs_" + tag, "18" + number)], false, windowed);
              if (tag === "unbound")
                await plainly("DELETE FROM catalog_provider_send_job_bindings WHERE job_id=$1", [job]);
              await both("m-" + tag, job, {
                meanwhile: () => worked(() => probe({ windows: true })),
                theirs: () => drained(windowed, otherControl),
              });
            }
          },

          async "n: profiles that change"() {
            for (const [number, [tag, change]] of Object.entries({ revoked: withdraw, replaced: replace }).entries())
              for (const begun of [false, true]) {
                const id = await pokemon(`obs_${tag}_${begun}`, `19${number}${Number(begun)}`);
                if (begun) await broken(id, { commands: 0 });
                const job = await submit([id]);
                await change(profile);
                await both(`n-${tag}${begun ? "-begun" : ""}`, job);
                await restore(profile);
              }
          },

          async "o: other names of a card and its set"() {
            const found = async (
              observationId: string,
              aliasText: string,
              given: Partial<Pick<CatalogAliasCandidate, "aliasType" | "confidence" | "reviewStatus" | "evidence">> & {
                key?: string;
                category?: CatalogAliasCandidate["provenance"]["sourceCategory"];
                language?: string;
              } = {},
            ) => {
              const { key, category, language, ...said } = given;
              const candidate = buildCatalogAliasCandidate({
                target: {
                  kind: key ? "reference-record" : "catalog-item",
                  targetKey: key ?? "card-name",
                  targetId: null,
                },
                aliasText,
                aliasLanguageCode: language ?? "ja",
                sourceLanguageCode: "en",
                aliasType: key ? "set-equivalent" : "provider-localized-name",
                confidence: "high",
                reviewStatus: "accepted",
                provenance: {
                  providerKey: "tcgdex",
                  observationId,
                  sourceCategory: category ?? "provider-localized-name",
                  sourceProfileKey: profile.profileKey,
                  sourceProfileVersion: profile.profileVersion,
                  mappingFingerprint: "synthetic",
                },
                evidence: { sharedId: observationId },
                ...said,
              });
              await services.catalogAliases.upsertSourceObservationAliasCandidates([candidate], AT);
              return candidate;
            };
            const named = await pokemon("obs_named", "200");
            await found(named, " Fur\u0113to  Two ");
            await found(named, "Automatic", { reviewStatus: "auto-accepted" });
            await found(named, "Pending", { reviewStatus: "pending", confidence: "candidate" });
            await found(named, "Rejected", { reviewStatus: "rejected" });
            await found(named, "Revoked", { reviewStatus: "revoked" });
            await found(named, "\u30E1\u30AC\u9032\u5316", { key: "expansion", reviewStatus: "auto-accepted" });
            await found(named, "Nowhere", { key: "product-line-of-old" });
            const official = { aliasType: "official-equivalent", language: "en" } as const;
            await found(named, "Official", { ...official, category: "provider-same-id-localized-endpoint" });
            await found(named, "official", { ...official, category: "curated-operator-mapping" });
            await both("o-named", await submit([named]));
            await both("o-named-again", await submit([named]));
            /** What a reviewer makes of one that a promotion proposed. */
            const review = async (
              aliasText: string,
              type: "AcceptCatalogAlias" | "RejectCatalogAlias" | "RevokeCatalogAlias",
            ) => {
              const [row] = await all(
                inc,
                "SELECT alias_hash AS hash FROM catalog_source_observation_alias_candidates WHERE observation_id=$1 AND alias_text=$2",
                [named, aliasText],
              );
              await services.catalogAliases.catalogAliasCommandHandler({
                streamId: catalogAliasStreamId(String(row!.hash)),
                command: { type, actor: "usr_reviewer", reason: "Reviewed." },
                context: others,
              });
            };
            const taken = (aliasText: string, reviewStatus: string) =>
              inc.query(
                "UPDATE catalog_source_observation_alias_candidates SET review_status=$3 WHERE observation_id=$1 AND alias_text=$2",
                [named, aliasText, reviewStatus],
              );
            await review("Pending", "AcceptCatalogAlias");
            await taken("Automatic", "revoked");
            await taken("Fur\u0113to  Two", "rejected");
            await both("o-reviewed", await submit([named]));
            // The provider finds the same names with other evidence, and names that it had not found before.
            await found(named, "Pending", { evidence: { sharedId: "another" } });
            await found(named, "Late");
            await revised(named, "200", "Another");
            await both("o-found-again", await submit([named]));
            const dying = await pokemon("obs_named_dying", "201");
            await found(dying, "Dying");
            await broken(dying, { before: "source-observation.promoted" });
            await both("o-interrupted", await submit([dying]));
            await found(dying, "Late");
            await both("o-reapplied", await reapply([dying]));
          },

          async "p: pictures"() {
            ask();
            const scryfall = (name: string, given: Answer) => answer("cards.scryfall.io", name, given);
            const front = scryfall("png/drawn.png", { ...png, body: await drawn(3) });
            const ids: string[] = [];
            for (const [number, [name, given]] of Object.entries<Answer>({
              drawn: { ...png, body: await drawn(3) },
              absent: { status: 404 },
              broken: { ...png, body: garbage },
              moved: { status: 302, to: front },
              large: { ...png, body: Buffer.alloc((10 << 20) + 1) },
              away: { status: 302, to: "https://images.fixture.invalid/away.png" },
              around: { status: 302, to: "https://cards.scryfall.io/png/around.png" },
            }).entries()) {
              ids.push(await magic("21" + number, { imageUrls: [scryfall(`png/${name}.png`, given)] }));
              labels.set(ids.at(-1)!, "magic " + name);
            }
            for (const [number, [name, given]] of Object.entries<Answer>({
              drawn: { ...webp, body: await drawn(13, "webp") },
              absent: { status: 404 },
              png: { ...png, body: await drawn(13) },
              broken: { ...webp, body: garbage },
              away: { status: 302, to: "https://images.fixture.invalid/high.webp" },
            }).entries())
              ids.push(await pokemon("obs_pictured_" + name, "30" + number, tcgdex("en/" + name, given)));
            ids.push(await pokemon("obs_pictured_elsewhere", "309", elsewhere));
            const lorcanaImage = (name: string, given: Answer) => answer("images.scrydex.com", name + ".png", given);
            for (const [number, [name, given]] of Object.entries<Answer>({
              drawn: { ...png, body: await drawn(23, "png", 734, 1024) },
              text: { type: "text/html", body: Buffer.from("<p>") },
              absent: { status: 410 },
              moved: { status: 301, to: answer("cdn.scrydex.com", "moved.png", { ...png, body: await drawn(27) }) },
              away: { status: 302, to: "https://images.fixture.invalid/away.png" },
              around: { status: 302, to: "https://images.scrydex.com/around.png" },
            }).entries()) {
              ids.push(await lorcana(20 + number, null, [lorcanaImage(name, given)]));
              labels.set(ids.at(-1)!, "lorcana " + name);
            }
            await pictured("p-pictures", await submit(ids, false, picturing), { hashes: true });
            await pictured("p-again", await submit(ids, false, picturing), { hashes: true });
            answers.set(front, { ...png, body: await drawn(7) });
            await pictured("p-repainted", await submit(ids.slice(0, 1), false, picturing), { hashes: true });
            for (const [host, name, format] of [
              ["images.lorcanajson.org", "cards/en/1/041.webp", "webp"],
              ["images.scrydex.com", "lorcana/tfc-041.png", "png"],
              ["cards.scryfall.io", "png/front/0/0/0000579f-7b35-4ed3-b44c-db2a538066fe.png", "png"],
              ["img.yugipedia.com", "placeholder/LOB-EN-box.png", "png"],
            ] as const)
              answer(host, name, { type: "image/" + format, body: await drawn(33, format, 734, 1024) });
            answer("ms.yugipedia.com", "/placeholder/LOB-EN-box.png", {
              status: 301,
              to: "https://img.yugipedia.com/placeholder/LOB-EN-box.png",
            });
            const kinds = await fixtures(CARDS);
            await pictured("p-kinds", await submit(kinds, false, picturing), { hashes: true });
            // A source that was kept as it came is known by the file's own hash, also while the Item's row is behind.
            const called = (label: string) => [...ids, ...kinds].find((id) => labels.get(id) === label)!;
            const received = [called("ygojson-yugioh-sealed-product-reference-data"), called("lorcana drawn")];
            const files = [
              "https://img.yugipedia.com/placeholder/LOB-EN-box.png",
              "https://images.scrydex.com/drawn.png",
            ].map((address) => answers.get(address)!.body!);
            const setsOf = async (id: string) => {
              const [row] = await all(
                inc,
                "SELECT payload FROM event_store_events WHERE stream_id=$1 AND event_type LIKE '%.product-asset-sets-set' ORDER BY stream_version DESC LIMIT 1",
                [item(itemOf(id))],
              );
              return (row!.payload as unknown as { productAssetSets: readonly ProductAssetSet[] }).productAssetSets;
            };
            const given: (readonly ProductAssetSet[])[] = [];
            for (const [at, id] of received.entries()) {
              const sourceHash = createHash("sha256").update(files[at]!).digest("hex");
              const [set] = await setsOf(id);
              expect(set!.sourceHash).not.toBe(sourceHash);
              given.push([{ ...set!, sourceHash }]);
              await onItem(itemOf(id), { type: "SetCatalogItemProductAssetSets", productAssetSets: given[at]! });
            }
            await pictured("p-received", await reapply(received, NOW, picturing), {
              hashes: true,
              before: () =>
                inc.query("UPDATE catalog_items SET product_asset_sets='[]' WHERE catalog_item_id=ANY($1)", [
                  received.map(itemOf),
                ]),
            });
            expect(await Promise.all(received.map(setsOf))).toEqual(given);
            // A plan that was begun keeps the picture it has.
            const planned = await pokemon(
              "obs_planned_picture",
              "310",
              tcgdex("en/planned", { ...webp, body: await drawn(17, "webp") }),
            );
            await broken(planned, { commands: 0 });
            await pictured("p-planned", await submit([planned], false, picturing));
            // Without a place to keep them a card that needs one is refused, before or after its Item is chosen.
            const kept = tcgdex("en/kept", { ...webp, body: await drawn(29, "webp") });
            const unstored = await submit([
              await pokemon("obs_unstored", "321", kept),
              await magic("231", { imageUrls: [front] }),
              await lorcana(29, null, [lorcanaImage("drawn", { ...png, body: await drawn(23, "png", 734, 1024) })]),
            ]);
            for (const side of [ofNative, ofIncumbent]) side.asks.length = 0;
            await both("p-unstored", unstored, { hashes: true });
            expect([...ofNative.asks, ...ofIncumbent.asks]).toEqual([]);
            // What befalls a worker while a provider takes its time.
            let gate = Promise.resolve();
            const slow = tcgdex("en/slow", { ...webp, body: await drawn(41, "webp"), held: () => gate });
            for (const [number, fate] of (["killed", "stopped"] as const).entries()) {
              const job = await submit([await pokemon("obs_slow_" + fate, "34" + number, slow)]);
              await pictured("p-slow-" + fate, job, {
                async meanwhile() {
                  let answered = () => {};
                  gate = new Promise((resolve) => (answered = resolve));
                  const pass = start({ pictures: studio });
                  await until("a picture that was asked for", async () => ofNative.asks.length > 0);
                  if (fate === "stopped") pass.stop();
                  else {
                    await pass.crash();
                    await until("the end of its session", async () => !(await working()));
                  }
                  const receipt = fate === "killed" ? "killed" : await pass.receipt();
                  answered();
                  note(`p-slow-${fate}-meanwhile`, receipt, await unitStates(native, job));
                  await control.query("DELETE FROM platform_control_leases");
                  await lapse();
                  return worked(() => probe({ pictures: studio }));
                },
              });
            }
            // A profile that is withdrawn while the picture is made keeps the card from being promoted.
            const late = tcgdex("en/late", { ...webp, body: await drawn(43, "webp"), held: () => gate });
            const withdrawn = await submit([await pokemon("obs_withdrawn", "350", late)]);
            const withdrawing = async (
              db: PgTransactionalPool,
              side: typeof ofNative,
              begin: () => Promise<string>,
            ) => {
              let answered = () => {};
              gate = new Promise((resolve) => (answered = resolve));
              const pass = begin();
              await until("a picture that was asked for", async () => side.asks.length > 0);
              await withdraw(profile, db);
              answered();
              return pass;
            };
            await pictured("p-withdrawn", withdrawn, {
              meanwhile: () => withdrawing(native, ofNative, () => probe({ pictures: studio })),
              theirs: () => withdrawing(inc, ofIncumbent, () => drained(picturing, otherControl)),
            });
            await restore(profile);
          },

          async "q: sets whose keys others hold"() {
            const author = async (id: string, typeKey: string, key: string, partOf?: string) => {
              await services.referenceData.referenceRecordCommandHandler({
                streamId: "catalog.reference-record-" + id,
                command: {
                  type: "CreateReferenceRecord",
                  referenceRecordId: id as ReferenceRecordId,
                  typeKey,
                  key,
                  name: english("Set " + key),
                  relationships: partOf
                    ? [{ relationshipType: "part-of", referenceId: partOf as ReferenceRecordId }]
                    : [],
                },
                context: others,
              });
            };
            await author("ref_line_other", "product-line", "other-game");
            await author("ref_other_set", "set", "qa1", "ref_line_other");
            await author("ref_both_1", "set", "qa2", "ref_line_other");
            await author("ref_both_2", "expansion", "one-piece-qa2", "ref_line_other");
            await author("ref_gameless", "set", "qa3");
            await both(
              "q-held",
              await submit([await setOf("QA0"), await setOf("QA1"), await setOf("QA2"), await setOf("QA3")]),
              {
                hashes: true,
              },
            );
            // While someone else creates sets a new one waits, and is given up at the last attempt.
            const busy = await submit([await setOf("QA4")]);
            await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [busy]);
            await inc.query(
              "INSERT INTO catalog_sync_fanout_leases VALUES ('catalog-scope-creation','another',now()+interval '1 hour')",
            );
            await both("q-busy", busy, { hashes: true });
            await inc.query("DELETE FROM catalog_sync_fanout_leases");
          },

          async "r: promoted observations that are brought up to date"() {
            const items = await fixtures(CARDS);
            await both("r-items", await reapply(items), { hashes: true });
            const sets = await fixtures(SETS);
            await both("r-sets", await reapply(sets, ORIGINAL), { hashes: true });
            const current = await reapply(sets, ORIGINAL);
            await resay(current, { reapplyProfileMode: NOW });
            await both("r-sets-now", current, { hashes: true });

            for (const [number, id] of [
              "obs_re_same",
              "obs_re_edited",
              "obs_re_changed",
              "obs_re_archived",
              "obs_re_itemless",
              "obs_re_outdated",
              "obs_re_streamless",
              "obs_re_blank",
            ].entries()) {
              await pokemon(id, "40" + number);
              await promoted(id);
            }
            await pokemon("obs_re_joined", "400", same("obs_re_same"));
            await promoted("obs_re_joined");
            await retitled(itemOf("obs_re_edited"));
            await revised("obs_re_changed", "402", "Another");
            await onItem(itemOf("obs_re_archived"), { type: "ArchiveCatalogItem" });
            await pokemon("obs_re_observed", "410");
            await pokemon("obs_re_rejected", "411");
            await onObservation("obs_re_rejected", { type: "RejectSourceObservation", reason: "No." });
            const job = await reapply([
              "obs_re_same",
              "obs_re_joined",
              "obs_re_edited",
              "obs_re_changed",
              "obs_re_archived",
              "obs_re_itemless",
              "obs_re_outdated",
              "obs_re_streamless",
              "obs_re_blank",
              "obs_re_observed",
              "obs_re_rejected",
              "obs_re_unknown",
            ]);
            await inc.query(
              `UPDATE ${UNITS} SET payload=payload||'{"observationId":" "}' WHERE job_id=$1 AND unit_id='obs_re_blank'`,
              [job],
            );
            await inc.query(
              "UPDATE catalog_source_observations SET promoted_catalog_item_id=NULL WHERE observation_id='obs_re_itemless'",
            );
            await inc.query(
              "UPDATE catalog_source_observations SET external_key='another-since' WHERE observation_id='obs_re_outdated'",
            );
            for (const table of ["event_store_events", "event_store_streams"])
              await plainly(`DELETE FROM ${table} WHERE stream_id=$1`, [item(itemOf("obs_re_streamless"))]);
            await both("r-states", job);
            await both("r-again", await reapply(["obs_re_same", "obs_re_joined", "obs_re_edited"]));
          },

          async "s: the version of a profile that a job goes by"() {
            const id = await pokemon("obs_pinned", "420");
            await promoted(id);
            const tcgdexVersion = await version(profile);
            const snapshot = {
              providerKey: profile.providerKey,
              profileKey: profile.profileKey,
              profileVersion: profile.profileVersion,
              ingestionUnitKey: unitKeyForCatalogProviderProfileVersion(tcgdexVersion),
            };
            const of = ({ providerKey, profileKey, profileVersion }: Identity) => ({
              profileSnapshot: { providerKey, profileKey, profileVersion },
            });
            for (const [tag, said, tables] of [
              ["its-job", { profileSnapshot: null, reapplyProfileMode: null }, [UNITS]],
              ["its-unit", { profileSnapshot: null, reapplyProfileMode: ORIGINAL }, [JOBS]],
              ["none", { profileSnapshot: null }],
              ["modeless", { reapplyProfileMode: null }],
              ["other-mode", { reapplyProfileMode: "another" }],
              ["gone", { profileSnapshot: { ...snapshot, profileVersion: "0" } }],
              ["other-unit", { profileSnapshot: { ...snapshot, ingestionUnitKey: "another:unit:key" } }],
              ["unitless", { profileSnapshot: { ...snapshot, ingestionUnitKey: null } }],
              ["other-kind", of(CARDS["tcgplayer-pokemon-sealed-product"])],
              ["incapable", of(SUPPORT["mtgjson-card-reference"])],
            ] as readonly (readonly [string, JsonObject, (readonly string[])?])[]) {
              const job = await reapply([id]);
              await resay(job, said, tables);
              await both("s-" + tag, job);
            }
            const set = await setOf("SE0");
            await services.sourceObservations.promoteObservation({ observationId: set, context: others });
            for (const [tag, identity] of Object.entries({
              set: SETS["scrydex-one-piece-set-reference"],
              "set-other-kind": SETS["mtgjson-set-reference"],
              "set-incapable": CARDS["scryfall-card-print"],
            })) {
              const job = await reapply([set], ORIGINAL);
              await resay(job, { ...of(identity), reapplyProfileMode: NOW });
              await both("s-" + tag, job, { hashes: true });
            }
            for (const [number, [column, value]] of [
              ["source_profile_key", "Legacy"],
              ["source_profile_version", " "],
              ["source_mapping_fingerprint", ""],
              ["source_profile_version", "0"],
            ].entries()) {
              const marked = await pokemon("obs_marked_" + number, "43" + number);
              await promoted(marked);
              const job = await reapply([marked, set], ORIGINAL);
              const [own] = await all(
                inc,
                `SELECT ${column} AS value FROM catalog_source_observations WHERE observation_id=$1`,
                [set],
              );
              const mark = (said: unknown) =>
                inc.query(`UPDATE catalog_source_observations SET ${column}=$1 WHERE observation_id=ANY($2)`, [
                  said,
                  [marked, set],
                ]);
              await mark(value);
              await both("s-marked-" + number, job, { hashes: true });
              await mark(own!.value);
            }
            for (const [number, [tag, change]] of Object.entries({ revoked: withdraw, replaced: replace }).entries()) {
              const own = await pokemon("obs_re_" + tag, "44" + number);
              await promoted(own);
              const jobs = [await reapply([own]), await reapply([own]), await reapply([own], ORIGINAL)];
              await resay(jobs[1]!, { profileSnapshot: null });
              await change(profile);
              await both("s-" + tag, jobs[0]!);
              for (const job of jobs.slice(1)) note("s-" + tag + "-says", await outcomes(native, job));
              await restore(profile);
            }
            for (const [tag, settings] of [
              ["provider", { CATALOG_INTEGRATION_REAPPLY_DISABLED: "tcgdex" }],
              ["unit", { CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED: snapshot.ingestionUnitKey }],
              ["mode", { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only" }],
              ["promotion", { CATALOG_INTEGRATION_PROMOTION_DISABLED: "tcgdex" }],
            ] as const)
              await both("s-stopped-" + tag, await reapply([id, "obs_nowhere"]), { settings });
            const contextless = await reapply([id]);
            await inc.query(`UPDATE ${JOBS} SET event_context=NULL WHERE job_id=$1`, [contextless]);
            await resay(contextless, { reapplyProfileMode: null });
            await both("s-contextless", contextless);
            const windowed = servicesUnder({
              CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true",
              DEPLOYMENT_ENVIRONMENT: "staging",
            });
            const unbound = await reapply([id], NOW, windowed);
            await resay(unbound, { reapplyProfileMode: null });
            await plainly("DELETE FROM catalog_provider_send_job_bindings WHERE job_id=$1", [unbound]);
            await both("s-unbound", unbound, {
              meanwhile: () => worked(() => probe({ windows: true })),
              theirs: () => drained(windowed, otherControl),
            });
          },

          async "t: Items that were begun to be brought up to date, and workers that stop"() {
            const edited = async (id: string, number: string) => {
              await pokemon(id, number);
              await promoted(id);
              await retitled(itemOf(id));
              await project();
              return id;
            };
            for (const [at, [name, point]] of Object.entries({
              held: { held: true },
              planned: { commands: 0 },
              begun: { commands: 1 },
              written: { before: "source-observation.promotion-plan-recorded" },
            } as const).entries()) {
              const id = await edited("obs_rebegun_" + name, "45" + at);
              const left = interrupted(point).reapplyObservations({
                observationIds: [id],
                context: others,
                reapplyProfileMode: NOW,
              });
              await expect(left).rejects.toThrow("Lost lease");
              await both("t-" + name, await reapply([id]));
            }
            const old = [await edited("obs_re_old_edited", "460"), await pokemon("obs_re_old", "461")];
            await promoted("obs_re_old");
            await revised("obs_re_old", "461", "Another");
            await promoted("obs_re_old");
            await unbound();
            await both("t-old", await reapply(old));
            const step = "source-observation.promotion-plan-recorded";
            for (const [number, name] of ["catalog-item.metadata-revised", step].entries()) {
              const killed = await reapply([await edited("obs_re_killed_" + number, "47" + number)]);
              await both(`t-killed-${number}`, killed, {
                async meanwhile() {
                  await at(name, 2);
                  const dying = start();
                  await until("a step under way", asleep);
                  await dying.crash();
                  await until("the end of its session", async () => !(await working()));
                  await unhinder([native]);
                  note(`t-killed-${number}-meanwhile`, await unitStates(native, killed));
                  await control.query("UPDATE platform_control_leases SET expires_at=now()");
                  await lapse();
                  return worked(() => probe());
                },
              });
            }
            const deposed = await reapply([await edited("obs_re_deposed", "480")]);
            await both("t-deposed", deposed, {
              async meanwhile() {
                await at(step, 3);
                const losing = start();
                await until("a step under way", asleep);
                await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
                await control.query(
                  "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
                );
                note("t-deposed-meanwhile", await losing.receipt(), await unitStates(native, deposed));
                await unhinder([native]);
                await control.query("DELETE FROM platform_control_leases");
                await lapse();
                return worked(() => probe());
              },
            });
            const halted = await reapply([await edited("obs_re_halted", "481"), await edited("obs_re_waiting", "482")]);
            await both("t-halted", halted, {
              async meanwhile() {
                await at(step, 1);
                const stopping = start();
                await until("a step under way", asleep);
                note("t-halted-another", await probe({ owner: "another-worker" }));
                stopping.stop();
                note("t-halted-meanwhile", await stopping.receipt(), await unitStates(native, halted));
                await unhinder([native]);
                return worked(() => probe());
              },
            });
            const rejected = await reapply([await edited("obs_re_theirs", "483")]);
            const rejects = moving(
              sourceObservationStreamId("obs_re_theirs"),
              "catalog.source-observation.rejected",
              { reason: "Theirs." },
              "evt_theirs_obs_re_theirs",
            );
            await both("t-rejected", rejected, {
              async meanwhile() {
                note("t-rejected-meanwhile", await against(native, ...rejects, () => probe()));
                await lapse();
                return worked(() => probe());
              },
              theirs: () => against(inc, ...rejects, incumbent),
            });
          },

          async "u: pictures of observations that are brought up to date"() {
            for (const [name, body] of [
              ["kept", await drawn(51, "webp")],
              ["redrawn", await drawn(52, "webp")],
              ["lost", await drawn(53, "webp")],
              ["away", await drawn(56, "webp")],
              ["late", await drawn(54, "webp")],
            ] as const)
              tcgdex("en/re-" + name, { ...webp, body });
            const ids: string[] = [];
            for (const [number, name] of ["kept", "redrawn", "lost", "away", "late"].entries()) {
              ids.push(
                await pokemon("obs_re_picture_" + name, "49" + number, {
                  imageBaseUrl: "https://assets.tcgdex.net/en/re-" + name,
                }),
              );
              await promoted(ids.at(-1)!, picturing);
            }
            const [late] = ids.splice(4);
            tcgdex("en/re-redrawn", { ...webp, body: await drawn(55, "webp") });
            tcgdex("en/re-lost", { status: 404 });
            tcgdex("en/re-away", { status: 302, to: strange });
            await pictured("u-pictures", await reapply(ids, NOW, picturing));
            await both("u-unstored", await reapply(ids));
            await pictured("u-items", await reapply(await fixtures(CARDS), NOW, picturing), { hashes: true });
            // A profile that is withdrawn while the picture is made is no longer what the job went by.
            const withdrawn = await reapply([late!], NOW, picturing);
            const withdrawing = async (
              db: PgTransactionalPool,
              side: typeof ofNative,
              begin: () => Promise<string>,
            ) => {
              let answered = () => {};
              const gate = new Promise<void>((resolve) => (answered = resolve));
              tcgdex("en/re-late", { ...webp, body: await drawn(54, "webp"), held: () => gate });
              const pass = begin();
              await until("a picture that was asked for", async () => side.asks.length > 0);
              await withdraw(profile, db);
              answered();
              return pass;
            };
            await pictured("u-withdrawn", withdrawn, {
              meanwhile: () => withdrawing(native, ofNative, () => probe({ pictures: studio })),
              theirs: () => withdrawing(inc, ofIncumbent, () => drained(picturing, otherControl)),
            });
            await restore(profile);
          },

          async "v: pictures that are refused after an Item has one"() {
            const known = tcgdex("en/known", { ...webp, body: await drawn(57, "webp") });
            const said = (number: string, illustrator: string) => ({
              card: { ...tcgdexCard.card, localId: number, illustrator },
              catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: "sv01-" + number, revision: illustrator },
            });
            // An Item keeps its picture, and is without one when the provider has none.
            const cards = [
              ["obs_shown", "500", elsewhere],
              ["obs_shown_no_more", "501", { imageBaseUrl: null, sourceImageUrls: [] }],
            ] as const;
            const ids = cards.map(([id]) => id);
            for (const [id, number] of cards) await promoted(await pokemon(id, number, known), picturing);
            for (const illustrator of ["Second", "Third"]) {
              for (const [id, number, now] of cards)
                await pokemon(id, number, { ...said(number, illustrator), ...now });
              await pictured("v-refused-" + illustrator, await submit(ids, false, picturing));
            }
            await pictured("v-refused-reapplied", await reapply(ids, NOW, picturing));

            // An earlier release named the address of any host, and ended before it was done.
            const before = async (id: string, number: string, point: Parameters<typeof interrupted>[0]) => {
              await pokemon(id, number, elsewhere);
              await broken(id, { ...point, plan: await planOfBefore(await recordOf(id)) });
              return id;
            };
            const written = { before: "source-observation.promoted" };
            const named = await before("obs_before_named", "510", written);
            const reapplied = await before("obs_before_reapplied", "511", written);
            const other = await before("obs_before_other", "512", written);
            await pokemon(other, "512", {
              ...said("512", "Another"),
              ...elsewhere,
              sourceImageUrls: ["https://images.fixture.invalid/other.png"],
            });
            const bound = await before("obs_before_bound", "513", { commands: 0 });
            await pictured("v-before", await submit([named, reapplied, other, bound], false, picturing));
            await pictured("v-before-again", await submit([named, other, bound], false, picturing));
            await pictured("v-before-reapplied", await reapply([reapplied], NOW, picturing));
          },

          async "w: pictures that an operator chose"() {
            const addressed = (id: string, imageUrls: readonly string[]) =>
              onItem(itemOf(id), { type: "SetCatalogItemImageUrls", imageUrls });
            const last = async (id: string) => {
              const [row] = await all(
                inc,
                "SELECT payload FROM event_store_events WHERE stream_id=$1 AND event_type LIKE '%.image-urls-set' ORDER BY stream_version DESC LIMIT 1",
                [item(itemOf(id))],
              );
              return (row!.payload as { imageUrls: readonly string[] }).imageUrls;
            };
            /** Items with a picture, whose address an operator changed since, twice for the one that is set back. */
            const chosen = async (way: string, tens: string) => {
              const ids: string[] = [];
              for (const [at, name] of ["given", "removed", "restored", "earlier"].entries()) {
                const id = `obs_${way}_${name}`;
                const first = tcgdex(`en/${way}-${name}`, { ...webp, body: await drawn(61 + at, "webp") });
                await promoted(await pokemon(id, tens + at, first), picturing);
                const own = await last(id);
                await addressed(id, name === "removed" ? [] : ["https://pictures.fixture.invalid/operator.webp"]);
                if (name === "restored") await addressed(id, own);
                // An address that a record named is the provider's, also when the next one names another.
                if (name === "earlier") {
                  const { normalized } = await recordOf(id);
                  await addressed(id, (normalized as unknown as { imageUrls: readonly string[] }).imageUrls);
                }
                ids.push(id);
              }
              return ids;
            };
            const refreshed = await chosen("refreshed", "52");
            for (const [at, id] of refreshed.entries())
              await revised(
                id,
                "52" + at,
                "Another",
                tcgdex("en/next-" + at, { ...webp, body: await drawn(71 + at, "webp") }),
              );
            await pictured("w-refreshed", await submit(refreshed, false, picturing));
            await pictured("w-refreshed-again", await reapply(refreshed, NOW, picturing));
            const reapplied = await chosen("reapplied", "53");
            for (const name of ["given", "removed", "restored", "earlier"])
              tcgdex("en/reapplied-" + name, { ...webp, body: await drawn(77, "webp") });
            await pictured("w-reapplied", await reapply(reapplied, NOW, picturing));
            // A refresh that was taking the picture away is finished as it was planned.
            const halfway = await pokemon(
              "obs_halfway",
              "540",
              tcgdex("en/halfway", { ...webp, body: await drawn(79, "webp") }),
            );
            await promoted(halfway, picturing);
            await revised(halfway, "540", "Another", { imageBaseUrl: null, sourceImageUrls: [] });
            await broken(halfway, { commands: "SetCatalogItemImageUrls" });
            expect(await last(halfway)).toEqual([]);
            await pictured("w-halfway", await submit([halfway], false, picturing));
          },

          async "x: an import that changes a record while it is applied"() {
            /**
             * Both lanes, when an import has recorded something else by the time they look at the record again. The
             * incumbent commits what it wrote to these streams before that, and the native lane only after it. `written`
             * names the last of these events where they are written one after another.
             */
            const since = async (tag: string, job: string, id: string, streams: string, written = "%") => {
              await project();
              const [row] = await all(inc, "SELECT status FROM catalog_source_observations WHERE observation_id=$1", [
                id,
              ]);
              const { normalized, ...record } = await recordOf(id);
              const said = JSON.stringify({
                ...record,
                sourceRecordHash: "since",
                normalized: { ...normalized, ...("illustrator" in normalized && { illustrator: "Since" }) },
              });
              const stream = sourceObservationStreamId(id);
              const kind = row!.status === "observed" ? "recorded" : "changed";
              const importing = `IF NEW.stream_id LIKE '${streams}' AND NEW.event_type LIKE '${written}' AND NOT EXISTS
                  (SELECT 1 FROM event_store_events WHERE event_id='evt_since_${id}') THEN
                UPDATE event_store_streams SET current_version=current_version+1,updated_at=date_trunc('milliseconds',now())
                  WHERE stream_id='${stream}';
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,
                    event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                  SELECT 'evt_since_${id}',stream_id,stream_version+1,tenant_id,stream_context_name,stream_category,
                    'catalog.source-observation.${kind}',$said$${said}$said$::jsonb,date_trunc('milliseconds',now()),
                    date_trunc('milliseconds',now()),performed_by_user_id,for_account_id
                  FROM event_store_events WHERE stream_id='${stream}' ORDER BY stream_version DESC LIMIT 1;
                END IF`;
              const during = async (db: PgTransactionalPool, trigger: string, pass: () => Promise<string>) => {
                await db.query(`CREATE FUNCTION imports() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${importing}; RETURN NULL; END$$;
                  CREATE ${trigger} FOR EACH ROW EXECUTE FUNCTION imports()`);
                const receipt = await pass();
                await db.query("DROP FUNCTION imports() CASCADE");
                return receipt + " | " + (await unitStates(db, job));
              };
              await both(tag, job, {
                meanwhile: () =>
                  during(native, "TRIGGER imports AFTER INSERT ON event_store_events", () => worked(() => probe())),
                theirs: () =>
                  during(
                    inc,
                    "CONSTRAINT TRIGGER imports AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
                    incumbent,
                  ),
              });
            };
            const fresh = await pokemon("obs_since_new", "600");
            await since("x-new", await submit([fresh]), fresh, item(itemOf(fresh)));
            await both("x-new-after", await submit([fresh]));
            await pokemon("obs_since_refreshed", "601");
            await promoted("obs_since_refreshed");
            const refreshed = await revised("obs_since_refreshed", "601", "Another");
            await since("x-refreshed", await submit([refreshed]), refreshed, item(itemOf(refreshed)));
            await both("x-refreshed-after", await submit([refreshed]));
            // What the import said is what the Item holds now.
            const applied = await all(
              native,
              "SELECT 1 FROM event_store_events WHERE stream_id=$1 AND payload->>'value'='Since'",
              [item(itemOf(refreshed))],
            );
            expect(applied).toHaveLength(1);
            const reapplied = await pokemon("obs_since_reapplied", "602");
            await promoted(reapplied);
            await retitled(itemOf(reapplied));
            await since("x-reapplied", await reapply([reapplied]), reapplied, item(itemOf(reapplied)));
            await both("x-reapplied-after", await submit([reapplied]));
            const set = await setOf("OPSINCE");
            await since("x-set", await submit([set]), set, "catalog.reference-record-%", "%.published");
            await both("x-set-after", await submit([set]));
          },

          async "y: a record whose Item was made before the promotion ended"() {
            const length = async (id: string) => {
              const [row] = await all(
                inc,
                "SELECT count(*)::int AS length FROM event_store_events WHERE stream_id=$1",
                [item(itemOf(id))],
              );
              return row!.length as number;
            };
            /** The Item is whole and somebody has renamed it, but the record does not say that it was promoted. */
            const left = async (id: string) => {
              await project();
              await broken(id, { before: "source-observation.promoted" });
              await project();
              await retitled(itemOf(id));
              return id;
            };
            // Its provider only dates the record anew, so the plan is completed and the name stays.
            const dated = await left(await pokemon("obs_left_dated", "610"));
            await onObservation(dated, {
              type: "RecordSourceObservation",
              ...(await recordOf(dated)),
              sourceUpdatedAt: "2026-11-01T00:00:00.000Z",
            });
            // So it is after a change that the plan knew of.
            await pokemon("obs_left_known", "611");
            const known = await left(await revised("obs_left_known", "611", "Another"));
            // One that the plan did not know of makes it a refresh.
            await left(await pokemon("obs_left_changed", "612"));
            const changed = await revised("obs_left_changed", "612", "Another");
            const ids = [dated, known, changed];
            const before = await Promise.all(ids.map(length));
            await both("y-left", await submit(ids));
            const after = await Promise.all(ids.map(length));
            expect(after.map((now, at) => now > before[at]!)).toEqual([false, false, true]);
            await both("y-left-again", await submit(ids));
          },

          async "z: pictures that TCGdex may not have"() {
            const address = (name: string) => "https://assets.tcgdex.net/en/me/mep/" + name;
            const arrives = async (name: string, tone: number) =>
              answers.set(address(name) + "/high.webp", { ...webp, body: await drawn(tone, "webp") });
            const ids: string[] = [];
            for (const [at, [name, given]] of Object.entries<Answer>({
              absent: { status: 404 },
              page: { type: "text/html", body: Buffer.from("<p>") },
              named: { status: 404 },
              unavailable: { status: 503 },
            }).entries())
              ids.push(
                await pokemon(
                  "obs_promo_" + name,
                  "55" + at,
                  promo(name, "55" + at, given, name === "named" ? address(name) : undefined),
                ),
              );
            const missing = await submit(ids, false, picturing);
            await inc.query(`UPDATE ${UNITS} SET attempt_count=4 WHERE job_id=$1`, [missing]);
            await pictured("z-missing", missing);
            await arrives("absent", 87);
            await pictured("z-arrived", await reapply(ids.slice(0, 2), NOW, picturing));

            // A plan that was begun without the picture is finished without it, and the next refresh adds it.
            const begun = await pokemon("obs_promo_begun", "560", promo("begun", "560", { status: 404 }));
            await broken(begun, { commands: 0 });
            // So is one over an Item that keeps the picture it has.
            const shown: string[] = [];
            for (const [at, name] of ["gone", "resumed"].entries()) {
              const number = "56" + (at + 1);
              const id = await pokemon(
                "obs_promo_" + name,
                number,
                promo(name, number, { ...webp, body: await drawn(89 + at, "webp") }),
              );
              await promoted(id, picturing);
              await revised(id, number, "Another", promo(name, number, { status: 404 }));
              shown.push(id);
            }
            await broken(shown[1]!, { commands: 0 });
            await arrives("begun", 91);
            await arrives("resumed", 93);
            await pictured("z-begun", await submit([begun, ...shown], false, picturing));
            await pictured("z-begun-again", await reapply([begun, ...shown], NOW, picturing));
          },

          async "z: a row that says less than an import has recorded"() {
            /** An import that only its marks tell from the one before, and a row that still has the earlier ones. */
            const behind = async (id: string, since: Partial<CatalogProviderSourceObservationInput>) => {
              await project();
              const marks = "source_record_hash, source_mapping_fingerprint";
              const [row] = await all(inc, `SELECT ${marks} FROM catalog_source_observations WHERE observation_id=$1`, [
                id,
              ]);
              await onObservation(id, { type: "RecordSourceObservation", ...(await recordOf(id)), ...since });
              await project();
              const { rowCount } = await inc.query(
                `UPDATE catalog_source_observations SET (${marks})=($2,$3) WHERE observation_id=$1`,
                [id, row!.source_record_hash, row!.source_mapping_fingerprint],
              );
              expect(rowCount).toBe(1);
              return id;
            };
            const hashed = await behind(await pokemon("obs_behind_hash", "620"), { sourceRecordHash: "since" });
            const mapped = await behind(await pokemon("obs_behind_mapping", "621"), {
              sourceMappingFingerprint: "since",
            });
            await promoted(await pokemon("obs_behind_changed", "622"));
            const changed = await behind(await revised("obs_behind_changed", "622", "Another"), {
              sourceRecordHash: "since",
            });
            await promoted(await pokemon("obs_behind_promoted", "623"));
            const reapplied = await behind("obs_behind_promoted", { sourceRecordHash: "since" });
            const stored = async () =>
              (
                await all(
                  native,
                  "SELECT stream_id, count(*)::int AS length FROM event_store_events WHERE stream_id=ANY($1) GROUP BY 1 ORDER BY 1",
                  [[hashed, mapped, changed, reapplied].map((id) => item(itemOf(id)))],
                )
              ).map((row) => row.stream_id as string);
            await both("z-behind", await submit([hashed, mapped, changed]));
            // Nothing of a refused one is an Item.
            expect(await stored()).toEqual([changed, reapplied].map((id) => item(itemOf(id))).sort());
            // Its row says that it changed, if not in what.
            await both("z-behind-reapplied", await reapply([reapplied]));
            // With the row as the import left it, the same card is promoted.
            await inc.query(
              "UPDATE catalog_source_observations SET source_record_hash='since' WHERE observation_id=ANY($1)",
              [[hashed, changed]],
            );
            await both("z-behind-after", await submit([hashed, changed]));
          },

          async "z: pictures of pokemon-tcg-data, whose host may be gone"() {
            const ids: string[] = [];
            for (const [at, [name, given]] of Object.entries<Answer>({
              drawn: { ...png, body: await drawn(95) },
              untyped: { body: await drawn(97) },
              absent: { status: 404 },
              unavailable: { status: 503 },
              dropped: { dropped: true },
              page: { ...png, body: Buffer.from("<p>") },
              webp: { ...webp, body: await drawn(99, "webp") },
            }).entries())
              ids.push(await pokemon("obs_elsewhere_" + name, "57" + at, filed(name, "57" + at, given)));
            await pictured("z-elsewhere", await submit(ids, false, picturing));
            answers.set("https://images.pokemontcg.io/synthetic/dropped.png", { ...png, body: await drawn(101) });
            await pictured("z-elsewhere-again", await reapply(ids, NOW, picturing));
          },
        };
        for (const [name, run] of Object.entries(cases)) {
          await run();
          console.info(name);
        }
      },
    );
    expect(receipts).toEqual(RECEIPTS);
  },
  900_000,
);

// What the native passes took, worked through, changed and could not do; what the incumbent processed.
const RECEIPTS: readonly string[] = [
  "a-items=ran 10 10 10 0 | processed 10",
  "a-items-says=lorcanajson-card-reference: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; obs_pokemon: promoted; scrydex-lorcana-card-print: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; scrydex-one-piece-card-print: promoted; scrydex-one-piece-sealed-product: promoted; scryfall-card-print: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; tcgplayer-lorcana-sealed-product: promoted; tcgplayer-mtg-sealed-product: promoted; tcgplayer-pokemon-sealed-product: promoted; ygojson-yugioh-sealed-product-reference-data: failed YGOJSON sealed product promotion is blocked because Yu-Gi-Oh! Set Reference Record '11111111-1111-4111-8111-111111111111' is missing.",
  "a-items-drafts=ran 10 10 10 0 | processed 10",
  "a-items-drafts-says=lorcanajson-card-reference: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; obs_pokemon: promoted; scrydex-lorcana-card-print: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; scrydex-one-piece-card-print: promoted; scrydex-one-piece-sealed-product: promoted; scryfall-card-print: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; tcgplayer-lorcana-sealed-product: promoted; tcgplayer-mtg-sealed-product: promoted; tcgplayer-pokemon-sealed-product: promoted; ygojson-yugioh-sealed-product-reference-data: failed YGOJSON sealed product promotion is blocked because Yu-Gi-Oh! Set Reference Record '11111111-1111-4111-8111-111111111111' is missing.",
  "a-items-again=ran 10 10 10 0 | processed 10",
  "a-items-again-says=lorcanajson-card-reference: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; obs_pokemon: promoted; scrydex-lorcana-card-print: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; scrydex-one-piece-card-print: promoted; scrydex-one-piece-sealed-product: promoted; scryfall-card-print: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; tcgplayer-lorcana-sealed-product: promoted; tcgplayer-mtg-sealed-product: promoted; tcgplayer-pokemon-sealed-product: promoted; ygojson-yugioh-sealed-product-reference-data: failed YGOJSON sealed product promotion is blocked because Yu-Gi-Oh! Set Reference Record '11111111-1111-4111-8111-111111111111' is missing.",
  "b-sets=ran 7 7 7 0 | processed 7",
  "b-sets-says=lorcanajson-set-reference: promoted; lorcast-set-reference: promoted; mtgjson-set-reference: promoted; scrydex-lorcana-set-reference: promoted; scrydex-one-piece-set-reference: promoted; ygojson-yugioh-set-reference-data: promoted; ygoprodeck-yugioh-set-reference: promoted",
  "b-sets-again=ran 7 7 7 0 | processed 7",
  "b-sets-again-says=lorcanajson-set-reference: promoted; lorcast-set-reference: promoted; mtgjson-set-reference: promoted; scrydex-lorcana-set-reference: promoted; scrydex-one-piece-set-reference: promoted; ygojson-yugioh-set-reference-data: promoted; ygoprodeck-yugioh-set-reference: promoted",
  "b-boxed=ran 1 1 1 0 | processed 1",
  "b-boxed-says=ygojson-yugioh-sealed-product-reference-data: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.",
  "b-support=ran 4 4 4 0 | processed 4",
  "b-support-says=mtgjson-card-reference: failed Provider 'mtgjson' does not support Catalog Item promotion.; scryfall-image-evidence: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; tcgplayer-mtg-single-card: failed Catalog promotion for provider 'tcgplayer' requires a Catalog Item source observation. Normalized kind 'provider-product' is not promotable.; ygoprodeck-yugioh-card-print: failed Catalog promotion for provider 'ygoprodeck' requires a Catalog Item source observation. Normalized kind 'yugioh-card-print' is not promotable.",
  "c-existing=ran 10 10 10 0 | processed 10",
  "c-existing-says=obs_alike: promoted; obs_changed: promoted; obs_edited: promoted; obs_lagging: promoted; obs_neighbour: promoted; obs_next: promoted; obs_other_card: failed promotion-target-shared-reference; obs_repeated: promoted; obs_same: failed promotion-target-shared-reference; obs_two: failed promotion-target-shared-reference",
  "c-twins=ran 1 1 1 0 | processed 1",
  "c-twins-says=obs_twin: failed Multiple Catalog Items match this Source Observation's deterministic card evidence.",
  "d-refused=ran 14 14 13 0 | processed 14",
  "d-refused-says= : failed No outcome.; obs_ambiguous: failed Multiple Catalog Items match this Source Observation's external catalog item references.; obs_archived: failed promotion-target-inactive; obs_deferred: promoted; obs_foreign: failed promotion-target-shared-reference; obs_itemless: failed Changed source observation is missing its promoted Catalog Item.; obs_itemless_since: failed Promoted source observation is missing its promoted Catalog Item.; obs_outdated: failed promotion-target-source-projection-outdated; obs_rejected: skipped Source observation is rejected.; obs_reoptioned: promoted; obs_unknown: failed Source observation was not found.; scryfall_card_en_synthetic-scryfall-901: failed Scryfall reference hierarchy did not resolve target record 'set'.; scryfall_card_en_synthetic-scryfall-902: failed Targeted template is missing required fields.; scryfall_card_en_synthetic-scryfall-903: failed Scryfall reference hierarchy did not resolve target record 'set'.",
  "e-held=ran 3 3 3 0 | processed 3",
  "e-held-says=obs_created_held: promoted; obs_joining_held: promoted; obs_refreshed_held: promoted",
  "e-planned=ran 3 3 3 0 | processed 3",
  "e-planned-says=obs_created_planned: promoted; obs_joining_planned: promoted; obs_refreshed_planned: promoted",
  "e-begun=ran 3 3 3 0 | processed 3",
  "e-begun-says=obs_created_begun: promoted; obs_joining_begun: promoted; obs_refreshed_begun: promoted",
  "e-half=ran 3 3 3 0 | processed 3",
  "e-half-says=obs_created_half: promoted; obs_joining_half: promoted; obs_refreshed_half: promoted",
  "e-written=ran 3 3 3 0 | processed 3",
  "e-written-says=obs_created_written: promoted; obs_joining_written: promoted; obs_refreshed_written: promoted",
  "e-changed-since=ran 3 3 3 0 | processed 3",
  "e-changed-since-says=obs_half_resaid: failed promotion-target-resume-conflict; obs_resaid: failed promotion-target-resume-conflict; obs_taken: failed promotion-target-retained-history-conflict",
  "e-sets=ran 2 2 2 0 | processed 2",
  "e-sets-says=QE0: promoted; QE1: promoted",
  "f-incoming=ran 10 10 10 0 | processed 10",
  "f-incoming-says=obs_incoming_13: failed promotion-target-retained-prefix; obs_incoming_14: failed promotion-target-retained-prefix; obs_incoming_15: promoted; obs_incoming_1: failed promotion-target-retained-prefix; obs_incoming_7: failed promotion-target-retained-prefix; obs_old_changed_too: promoted; obs_old_edited_too: promoted; obs_old_mismapped_too: failed promotion-target-source-fingerprint-conflict; obs_old_misprinted_too: failed promotion-target-retained-fingerprint-conflict; obs_old_refreshed_too: promoted",
  "f-own=ran 10 10 10 0 | processed 10",
  "f-own-says=obs_old_13: promoted; obs_old_14: promoted; obs_old_15: promoted; obs_old_1: promoted; obs_old_7: promoted; obs_old_changed: promoted; obs_old_edited: promoted; obs_old_mismapped: failed promotion-target-source-fingerprint-conflict; obs_old_misprinted: promoted; obs_old_refreshed: promoted",
  "g-provider=ran 2 2 2 0 | processed 2",
  "g-provider-says=obs_nowhere: failed Source observation was not found.; obs_stopped: failed Catalog integration promotion is disabled for the configured provider scope.",
  "g-unit=ran 2 2 2 0 | processed 2",
  "g-unit-says=obs_nowhere: failed Source observation was not found.; obs_stopped: failed Catalog integration promotion is disabled for the configured ingestion-unit scope.",
  "g-mode=ran 2 2 2 0 | processed 2",
  "g-mode-says=obs_nowhere: failed Catalog Integration Control Plane read-only mode is active.; obs_stopped: failed Catalog Integration Control Plane read-only mode is active.",
  "g-game=ran 2 2 2 0 | processed 2",
  "g-game-says=obs_nowhere: failed Source observation was not found.; obs_stopped: failed Pokemon production sync requires recorded provider-data signoff and staging UAT evidence.",
  "g-other=ran 2 2 2 0 | processed 2",
  "g-other-says=obs_nowhere: failed Source observation was not found.; obs_stopped: promoted",
  "h-contextless=ran 1 1 1 0 | processed 1",
  "h-contextless-says=obs_contextless: failed Source Observation bulk job is missing claim context.",
  "h-draft-job=ran 1 1 1 0 | processed 1",
  "h-draft-job-says=scryfall_card_en_synthetic-scryfall-953: promoted",
  "h-draft-unit=ran 1 1 1 0 | processed 1",
  "h-draft-unit-says=scryfall_card_en_synthetic-scryfall-954: promoted",
  "h-draft-neither=ran 1 1 1 0 | processed 1",
  "h-draft-neither-says=scryfall_card_en_synthetic-scryfall-957: failed Targeted template is missing required fields.",
  "i-killed-0-meanwhile=obs_killed_0 running 1 | contended",
  "i-killed-0=ran 1 1 1 0 | processed 1",
  "i-killed-0-says=obs_killed_0: promoted",
  "i-deposed-0-meanwhile=lease lost | obs_deposed_0 running 1",
  "i-deposed-0=ran 1 1 1 0 | processed 1",
  "i-deposed-0-says=obs_deposed_0: promoted",
  "i-halted-0-meanwhile=ran 1 1 1 0 | obs_halted_0 completed 1, obs_waiting_0 queued 0",
  "i-halted-0=ran 1 1 1 0 | processed 2",
  "i-halted-0-says=obs_halted_0: promoted; obs_waiting_0: promoted",
  "i-killed-1-meanwhile=obs_killed_1 running 1 | contended",
  "i-killed-1=ran 1 1 1 0 | processed 1",
  "i-killed-1-says=obs_killed_1: promoted",
  "i-deposed-1-meanwhile=lease lost | obs_deposed_1 running 1",
  "i-deposed-1=ran 1 1 1 0 | processed 1",
  "i-deposed-1-says=obs_deposed_1: promoted",
  "i-halted-1-meanwhile=ran 1 1 1 0 | obs_halted_1 completed 1, obs_waiting_1 queued 0",
  "i-halted-1=ran 1 1 1 0 | processed 2",
  "i-halted-1-says=obs_halted_1: promoted; obs_waiting_1: promoted",
  "i-turns-meanwhile=contended",
  "i-turns=ran 1 1 1 0 | processed 1",
  "i-turns-says=obs_turn: promoted",
  "j-rejected-meanwhile=ran 1 1 1 0 | obs_theirs failed 1",
  "j-rejected=ran 0 0 0 0 | processed 1",
  "j-rejected-says=obs_theirs: failed This item changed while it was being promoted. Promote it again.",
  "j-recovered=ran 1 1 1 0 | processed 1",
  "j-recovered-says=obs_recovered: promoted",
  "j-hindered-meanwhile=ran 1 0 0 1 | obs_hindered queued 1",
  "j-hindered=ran 1 1 1 0 | processed 1",
  "j-hindered-says=obs_hindered: promoted",
  "k-reserved=ran 3 3 3 0 | processed 3",
  "k-reserved-says=obs_committed: promoted; obs_open: promoted; obs_unreserved: promoted",
  "k-unsettled=ran 1 0 0 1 | obs_unsettled queued 1",
  "k-unsettled-incumbent=processed 1 | obs_unsettled failed 1 | obs_unsettled: failed This item changed while it was being promoted. Promote it again.",
  "k-settled-since=ran 1 1 1 0 | obs_unsettled: promoted",
  "m-bound=ran 1 1 1 0 | processed 1",
  "m-bound-says=obs_bound: promoted",
  "m-unbound=ran 1 1 1 0 | processed 1",
  "m-unbound-says=obs_unbound: failed Catalog provider-send window stopped (stale-binding).",
  "n-revoked=ran 1 1 1 0 | processed 1",
  "n-revoked-says=obs_revoked_false: failed Provider 'tcgdex' does not support Catalog Item promotion.",
  "n-revoked-begun=ran 1 1 1 0 | processed 1",
  "n-revoked-begun-says=obs_revoked_true: failed Provider 'tcgdex' does not support Catalog Item promotion.",
  "n-replaced=ran 1 1 1 0 | processed 1",
  "n-replaced-says=obs_replaced_false: promoted",
  "n-replaced-begun=ran 1 1 1 0 | processed 1",
  "n-replaced-begun-says=obs_replaced_true: failed promotion-target-resume-conflict",
  "o-named=ran 1 1 1 0 | processed 1",
  "o-named-says=obs_named: promoted",
  "o-named-again=ran 1 1 1 0 | processed 1",
  "o-named-again-says=obs_named: promoted",
  "o-reviewed=ran 1 1 1 0 | processed 1",
  "o-reviewed-says=obs_named: promoted",
  "o-found-again=ran 1 1 1 0 | processed 1",
  "o-found-again-says=obs_named: failed promotion-target-retained-fingerprint-conflict",
  "o-interrupted=ran 1 1 1 0 | processed 1",
  "o-interrupted-says=obs_named_dying: promoted",
  "o-reapplied=ran 1 1 1 0 | processed 1",
  "o-reapplied-says=obs_named_dying: reapplied",
  "p-pictures=ran 19 19 19 0 | processed 19",
  "p-pictures-says=lorcana absent: failed asset-processing-failed Lorcana image asset request failed with 410 for https://images.scrydex.com/absent.png.; lorcana around: failed asset-processing-failed A picture address redirected too many times.; lorcana away: promoted; lorcana drawn: promoted; lorcana moved: promoted; lorcana text: failed asset-processing-failed Lorcana image asset response must be an image for https://images.scrydex.com/text.png.; magic absent: failed asset-processing-failed not-found; magic around: failed asset-processing-failed redirect-refused; magic away: failed asset-processing-failed redirect-refused; magic broken: failed asset-processing-failed Input buffer contains unsupported image format; magic drawn: promoted; magic large: failed asset-processing-failed response-too-large; magic moved: promoted; obs_pictured_absent: failed asset-processing-failed TCGdex asset request failed with 404 for https://assets.tcgdex.net/en/absent/high.webp.; obs_pictured_away: promoted; obs_pictured_broken: failed asset-processing-failed Input buffer contains unsupported image format; obs_pictured_drawn: promoted; obs_pictured_elsewhere: promoted; obs_pictured_png: failed asset-processing-failed TCGdex high quality asset must be image/webp for https://assets.tcgdex.net/en/png/high.webp.",
  "p-pictures-kept=26 asked, 35 kept",
  "p-again=ran 19 19 19 0 | processed 19",
  "p-again-says=lorcana absent: failed asset-processing-failed Lorcana image asset request failed with 410 for https://images.scrydex.com/absent.png.; lorcana around: failed asset-processing-failed A picture address redirected too many times.; lorcana away: promoted; lorcana drawn: promoted; lorcana moved: promoted; lorcana text: failed asset-processing-failed Lorcana image asset response must be an image for https://images.scrydex.com/text.png.; magic absent: failed asset-processing-failed not-found; magic around: failed asset-processing-failed redirect-refused; magic away: failed asset-processing-failed redirect-refused; magic broken: failed asset-processing-failed Input buffer contains unsupported image format; magic drawn: promoted; magic large: failed asset-processing-failed response-too-large; magic moved: promoted; obs_pictured_absent: failed asset-processing-failed TCGdex asset request failed with 404 for https://assets.tcgdex.net/en/absent/high.webp.; obs_pictured_away: promoted; obs_pictured_broken: failed asset-processing-failed Input buffer contains unsupported image format; obs_pictured_drawn: promoted; obs_pictured_elsewhere: promoted; obs_pictured_png: failed asset-processing-failed TCGdex high quality asset must be image/webp for https://assets.tcgdex.net/en/png/high.webp.",
  "p-again-kept=23 asked, 0 kept",
  "p-repainted=ran 1 1 1 0 | processed 1",
  "p-repainted-says=magic drawn: promoted",
  "p-repainted-kept=0 asked, 0 kept",
  "p-kinds=ran 9 9 9 0 | processed 9",
  "p-kinds-says=lorcanajson-card-reference: promoted; scrydex-lorcana-card-print: promoted; scrydex-one-piece-card-print: promoted; scrydex-one-piece-sealed-product: promoted; scryfall-card-print: failed asset-processing-failed not-found; tcgplayer-lorcana-sealed-product: promoted; tcgplayer-mtg-sealed-product: promoted; tcgplayer-pokemon-sealed-product: promoted; ygojson-yugioh-sealed-product-reference-data: promoted",
  "p-kinds-kept=5 asked, 21 kept",
  "p-received=ran 2 2 2 0 | processed 2",
  "p-received-says=lorcana drawn: reapplied; ygojson-yugioh-sealed-product-reference-data: reapplied",
  "p-received-kept=3 asked, 0 kept",
  "p-planned=ran 1 1 1 0 | processed 1",
  "p-planned-says=obs_planned_picture: promoted",
  "p-planned-kept=1 asked, 0 kept",
  "p-unstored=ran 3 3 3 0 | processed 3",
  "p-unstored-says=obs_unstored: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; scrydex_lorcana_card_EN_synthetic-29: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.; scryfall_card_en_synthetic-scryfall-231: failed asset-processing-failed Catalog asset storage is required to promote source observation image assets.",
  "p-slow-killed-meanwhile=killed | obs_slow_killed running 1",
  "p-slow-killed=ran 1 1 1 0 | processed 1",
  "p-slow-killed-says=obs_slow_killed: promoted",
  "p-slow-killed-kept=1 asked, 7 kept",
  "p-slow-stopped-meanwhile=ran 1 1 1 0 | obs_slow_stopped queued 1",
  "p-slow-stopped=ran 1 1 1 0 | processed 1",
  "p-slow-stopped-says=obs_slow_stopped: promoted",
  "p-slow-stopped-kept=1 asked, 7 kept",
  "p-withdrawn=ran 1 1 1 0 | processed 1",
  "p-withdrawn-says=obs_withdrawn: failed Provider 'tcgdex' does not support Catalog Item promotion.",
  "p-withdrawn-kept=1 asked, 7 kept",
  "q-held=ran 4 4 4 0 | processed 4",
  "q-held-says=QA0: promoted; QA1: promoted; QA2: promoted; QA3: promoted",
  "q-busy=ran 1 1 1 0 | processed 1",
  "q-busy-says=QA4: failed Other sets are being created right now. Try again shortly.",
  "r-items=ran 9 9 8 0 | processed 9",
  "r-items-says=lorcanajson-card-reference: failed Catalog asset storage is required to promote source observation image assets.; scrydex-lorcana-card-print: failed Catalog asset storage is required to promote source observation image assets.; scrydex-one-piece-card-print: reapplied; scrydex-one-piece-sealed-product: reapplied; scryfall-card-print: skipped Source observation is observed.; tcgplayer-lorcana-sealed-product: reapplied; tcgplayer-mtg-sealed-product: reapplied; tcgplayer-pokemon-sealed-product: reapplied; ygojson-yugioh-sealed-product-reference-data: failed Catalog asset storage is required to promote source observation image assets.",
  "r-sets=ran 7 7 7 0 | processed 7",
  "r-sets-says=lorcanajson-set-reference: reapplied; lorcast-set-reference: reapplied; mtgjson-set-reference: reapplied; scrydex-lorcana-set-reference: reapplied; scrydex-one-piece-set-reference: reapplied; ygojson-yugioh-set-reference-data: reapplied; ygoprodeck-yugioh-set-reference: reapplied",
  "r-sets-now=ran 7 7 7 0 | processed 7",
  "r-sets-now-says=lorcanajson-set-reference: reapplied; lorcast-set-reference: reapplied; mtgjson-set-reference: reapplied; scrydex-lorcana-set-reference: reapplied; scrydex-one-piece-set-reference: reapplied; ygojson-yugioh-set-reference-data: reapplied; ygoprodeck-yugioh-set-reference: reapplied",
  "r-states=ran 12 12 9 0 | processed 12",
  "r-states-says= : failed No outcome.; obs_re_archived: failed promotion-target-inactive; obs_re_changed: skipped Source observation is changed.; obs_re_edited: reapplied; obs_re_itemless: failed Promoted source observation is missing its Catalog Item.; obs_re_joined: reapplied; obs_re_observed: skipped Source observation is observed.; obs_re_outdated: failed promotion-target-source-projection-outdated; obs_re_rejected: skipped Source observation is rejected.; obs_re_same: reapplied; obs_re_streamless: failed promotion-target-missing-recorded-target; obs_re_unknown: failed Source observation was not found.",
  "r-again=ran 3 3 3 0 | processed 3",
  "r-again-says=obs_re_edited: reapplied; obs_re_joined: reapplied; obs_re_same: reapplied",
  "s-its-job=ran 1 1 1 0 | processed 1",
  "s-its-job-says=obs_pinned: reapplied",
  "s-its-unit=ran 1 1 1 0 | processed 1",
  "s-its-unit-says=obs_pinned: reapplied",
  "s-none=ran 1 1 1 0 | processed 1",
  "s-none-says=obs_pinned: reapplied",
  "s-modeless=ran 1 1 1 0 | processed 1",
  "s-modeless-says=obs_pinned: failed Source Observation bulk reapply job itself is missing reapply profile mode.",
  "s-other-mode=ran 1 1 1 0 | processed 1",
  "s-other-mode-says=obs_pinned: failed Source Observation bulk reapply job itself is missing reapply profile mode.",
  "s-gone=ran 1 1 1 0 | processed 1",
  "s-gone-says=obs_pinned: failed Catalog provider profile version tcgdex@0 from the integration job snapshot was not found.",
  "s-other-unit=ran 1 1 1 0 | processed 1",
  "s-other-unit-says=obs_pinned: failed Catalog provider profile version tcgdex@2026.06.03 from the integration job snapshot was not found.",
  "s-unitless=ran 1 1 1 0 | processed 1",
  "s-unitless-says=obs_pinned: reapplied",
  "s-other-kind=ran 1 1 1 0 | processed 1",
  "s-other-kind-says=obs_pinned: failed Provider 'tcgplayer' promotion mapping 'pokemon-sealed-product' is not compatible with 'pokemon-card' observations.",
  "s-incapable=ran 1 1 1 0 | processed 1",
  "s-incapable-says=obs_pinned: failed Provider 'mtgjson' does not support Catalog Item promotion.",
  "s-set=ran 1 1 1 0 | processed 1",
  "s-set-says=SE0: reapplied",
  "s-set-other-kind=ran 1 1 1 0 | processed 1",
  "s-set-other-kind-says=SE0: failed Provider 'mtgjson' reference promotion mapping 'magic-set-reference' is not compatible with 'one-piece-set-reference' observations.",
  "s-set-incapable=ran 1 1 1 0 | processed 1",
  "s-set-incapable-says=SE0: failed Provider 'scryfall' does not support Reference Data promotion.",
  "s-marked-0=ran 2 2 2 0 | processed 2",
  "s-marked-0-says=SE0: failed Source Observation scrydex_one_piece_set_en_SE0 is missing original source profile key and cannot be reapplied with original-source-profile mode.; obs_marked_0: failed Source Observation obs_marked_0 is missing original source profile key and cannot be reapplied with original-source-profile mode.",
  "s-marked-1=ran 2 2 2 0 | processed 2",
  "s-marked-1-says=SE0: failed Source Observation scrydex_one_piece_set_en_SE0 is missing original source profile version and cannot be reapplied with original-source-profile mode.; obs_marked_1: failed Source Observation obs_marked_1 is missing original source profile version and cannot be reapplied with original-source-profile mode.",
  "s-marked-2=ran 2 2 2 0 | processed 2",
  "s-marked-2-says=SE0: failed Source Observation scrydex_one_piece_set_en_SE0 is missing original source mapping fingerprint and cannot be reapplied with original-source-profile mode.; obs_marked_2: failed Source Observation obs_marked_2 is missing original source mapping fingerprint and cannot be reapplied with original-source-profile mode.",
  "s-marked-3=ran 2 2 2 0 | processed 2",
  "s-marked-3-says=SE0: failed Catalog provider profile version scrydex@0 from Source Observation scrydex_one_piece_set_en_SE0 was not found.; obs_marked_3: failed Catalog provider profile version tcgdex@0 from Source Observation obs_marked_3 was not found.",
  "s-revoked=ran 3 3 3 0 | processed 3",
  "s-revoked-says=obs_re_revoked: reapplied",
  "s-revoked-says=obs_re_revoked: failed Provider 'tcgdex' does not support Catalog Item promotion.",
  "s-revoked-says=obs_re_revoked: reapplied",
  "s-replaced=ran 3 3 3 0 | processed 3",
  "s-replaced-says=obs_re_replaced: reapplied",
  "s-replaced-says=obs_re_replaced: reapplied",
  "s-replaced-says=obs_re_replaced: reapplied",
  "s-stopped-provider=ran 2 2 2 0 | processed 2",
  "s-stopped-provider-says=obs_nowhere: failed Source observation was not found.; obs_pinned: failed Catalog integration reapply is disabled for the configured provider scope.",
  "s-stopped-unit=ran 2 2 2 0 | processed 2",
  "s-stopped-unit-says=obs_nowhere: failed Source observation was not found.; obs_pinned: failed Catalog integration reapply is disabled for the configured ingestion-unit scope.",
  "s-stopped-mode=ran 2 2 2 0 | processed 2",
  "s-stopped-mode-says=obs_nowhere: failed Catalog Integration Control Plane read-only mode is active.; obs_pinned: failed Catalog Integration Control Plane read-only mode is active.",
  "s-stopped-promotion=ran 2 2 2 0 | processed 2",
  "s-stopped-promotion-says=obs_nowhere: failed Source observation was not found.; obs_pinned: reapplied",
  "s-contextless=ran 1 1 1 0 | processed 1",
  "s-contextless-says=obs_pinned: failed Source Observation bulk job is missing claim context.",
  "s-unbound=ran 1 1 1 0 | processed 1",
  "s-unbound-says=obs_pinned: failed Catalog provider-send window stopped (stale-binding).",
  "t-held=ran 1 1 1 0 | processed 1",
  "t-held-says=obs_rebegun_held: reapplied",
  "t-planned=ran 1 1 1 0 | processed 1",
  "t-planned-says=obs_rebegun_planned: reapplied",
  "t-begun=ran 1 1 1 0 | processed 1",
  "t-begun-says=obs_rebegun_begun: reapplied",
  "t-written=ran 1 1 1 0 | processed 1",
  "t-written-says=obs_rebegun_written: reapplied",
  "t-old=ran 2 2 2 0 | processed 2",
  "t-old-says=obs_re_old: reapplied; obs_re_old_edited: reapplied",
  "t-killed-0-meanwhile=obs_re_killed_0 running 1",
  "t-killed-0=ran 1 1 1 0 | processed 1",
  "t-killed-0-says=obs_re_killed_0: reapplied",
  "t-killed-1-meanwhile=obs_re_killed_1 running 1",
  "t-killed-1=ran 1 1 1 0 | processed 1",
  "t-killed-1-says=obs_re_killed_1: reapplied",
  "t-deposed-meanwhile=lease lost | obs_re_deposed running 1",
  "t-deposed=ran 1 1 1 0 | processed 1",
  "t-deposed-says=obs_re_deposed: reapplied",
  "t-halted-another=contended",
  "t-halted-meanwhile=ran 1 1 1 0 | obs_re_halted completed 1, obs_re_waiting queued 0",
  "t-halted=ran 1 1 1 0 | processed 2",
  "t-halted-says=obs_re_halted: reapplied; obs_re_waiting: reapplied",
  "t-rejected-meanwhile=ran 1 1 1 0",
  "t-rejected=ran 0 0 0 0 | processed 1",
  "t-rejected-says=obs_re_theirs: failed This item changed while it was being promoted. Promote it again.",
  "u-pictures=ran 4 4 4 0 | processed 4",
  "u-pictures-says=obs_re_picture_away: reapplied; obs_re_picture_kept: reapplied; obs_re_picture_lost: failed TCGdex asset request failed with 404 for https://assets.tcgdex.net/en/re-lost/high.webp.; obs_re_picture_redrawn: reapplied",
  "u-pictures-kept=4 asked, 7 kept",
  "u-unstored=ran 4 4 4 0 | processed 4",
  "u-unstored-says=obs_re_picture_away: failed Catalog asset storage is required to promote source observation image assets.; obs_re_picture_kept: failed Catalog asset storage is required to promote source observation image assets.; obs_re_picture_lost: failed Catalog asset storage is required to promote source observation image assets.; obs_re_picture_redrawn: failed Catalog asset storage is required to promote source observation image assets.",
  "u-items=ran 9 9 8 0 | processed 9",
  "u-items-says=lorcanajson-card-reference: reapplied; scrydex-lorcana-card-print: failed promotion-target-retained-history-conflict; scrydex-one-piece-card-print: reapplied; scrydex-one-piece-sealed-product: reapplied; scryfall-card-print: skipped Source observation is observed.; tcgplayer-lorcana-sealed-product: reapplied; tcgplayer-mtg-sealed-product: reapplied; tcgplayer-pokemon-sealed-product: reapplied; ygojson-yugioh-sealed-product-reference-data: reapplied",
  "u-items-kept=3 asked, 0 kept",
  "u-withdrawn=ran 1 1 1 0 | processed 1",
  "u-withdrawn-says=obs_re_picture_late: failed promotion-target-profile-selection-changed",
  "u-withdrawn-kept=1 asked, 0 kept",
  "v-refused-Second=ran 2 2 2 0 | processed 2",
  "v-refused-Second-says=obs_shown: promoted; obs_shown_no_more: promoted",
  "v-refused-Second-kept=0 asked, 0 kept",
  "v-refused-Third=ran 2 2 2 0 | processed 2",
  "v-refused-Third-says=obs_shown: promoted; obs_shown_no_more: promoted",
  "v-refused-Third-kept=0 asked, 0 kept",
  "v-refused-reapplied=ran 2 2 2 0 | processed 2",
  "v-refused-reapplied-says=obs_shown: reapplied; obs_shown_no_more: reapplied",
  "v-refused-reapplied-kept=0 asked, 0 kept",
  "v-before=ran 4 4 4 0 | processed 4",
  "v-before-says=obs_before_bound: failed promotion-target-resume-conflict; obs_before_named: promoted; obs_before_other: promoted; obs_before_reapplied: promoted",
  "v-before-kept=0 asked, 0 kept",
  "v-before-again=ran 3 3 3 0 | processed 3",
  "v-before-again-says=obs_before_bound: failed promotion-target-resume-conflict; obs_before_named: promoted; obs_before_other: promoted",
  "v-before-again-kept=0 asked, 0 kept",
  "v-before-reapplied=ran 1 1 1 0 | processed 1",
  "v-before-reapplied-says=obs_before_reapplied: reapplied",
  "v-before-reapplied-kept=0 asked, 0 kept",
  "w-refreshed=ran 4 4 4 0 | processed 4",
  "w-refreshed-says=obs_refreshed_earlier: promoted; obs_refreshed_given: promoted; obs_refreshed_removed: promoted; obs_refreshed_restored: promoted",
  "w-refreshed-kept=2 asked, 14 kept",
  "w-refreshed-again=ran 4 4 4 0 | processed 4",
  "w-refreshed-again-says=obs_refreshed_earlier: reapplied; obs_refreshed_given: reapplied; obs_refreshed_removed: reapplied; obs_refreshed_restored: reapplied",
  "w-refreshed-again-kept=2 asked, 0 kept",
  "w-reapplied=ran 4 4 4 0 | processed 4",
  "w-reapplied-says=obs_reapplied_earlier: reapplied; obs_reapplied_given: reapplied; obs_reapplied_removed: reapplied; obs_reapplied_restored: reapplied",
  "w-reapplied-kept=2 asked, 14 kept",
  "w-halfway=ran 1 1 1 0 | processed 1",
  "w-halfway-says=obs_halfway: promoted",
  "w-halfway-kept=0 asked, 0 kept",
  "x-new=ran 1 1 1 0 | obs_since_new failed 1 | processed 1 | obs_since_new failed 1",
  "x-new-says=obs_since_new: failed An import changed this source observation while it was being applied. Apply it again.",
  "x-new-after=ran 1 1 1 0 | processed 1",
  "x-new-after-says=obs_since_new: promoted",
  "x-refreshed=ran 1 1 1 0 | obs_since_refreshed failed 1 | processed 1 | obs_since_refreshed failed 1",
  "x-refreshed-says=obs_since_refreshed: failed An import changed this source observation while it was being applied. Apply it again.",
  "x-refreshed-after=ran 1 1 1 0 | processed 1",
  "x-refreshed-after-says=obs_since_refreshed: promoted",
  "x-reapplied=ran 1 1 1 0 | obs_since_reapplied failed 1 | processed 1 | obs_since_reapplied failed 1",
  "x-reapplied-says=obs_since_reapplied: failed An import changed this source observation while it was being applied. Apply it again.",
  "x-reapplied-after=ran 1 1 1 0 | processed 1",
  "x-reapplied-after-says=obs_since_reapplied: promoted",
  "x-set=ran 1 1 1 0 | OPSINCE failed 1 | processed 1 | OPSINCE failed 1",
  "x-set-says=OPSINCE: failed An import changed this source observation while it was being applied. Apply it again.",
  "x-set-after=ran 1 1 1 0 | processed 1",
  "x-set-after-says=OPSINCE: promoted",
  "y-left=ran 3 3 3 0 | processed 3",
  "y-left-says=obs_left_changed: promoted; obs_left_dated: promoted; obs_left_known: promoted",
  "y-left-again=ran 3 3 3 0 | processed 3",
  "y-left-again-says=obs_left_changed: promoted; obs_left_dated: promoted; obs_left_known: promoted",
  "z-missing=ran 4 4 4 0 | processed 4",
  "z-missing-says=obs_promo_absent: promoted; obs_promo_named: failed asset-processing-failed TCGdex asset request failed with 404 for https://assets.tcgdex.net/en/me/mep/named/high.webp.; obs_promo_page: promoted; obs_promo_unavailable: failed asset-processing-failed TCGdex asset request failed with 503 for https://assets.tcgdex.net/en/me/mep/unavailable/high.webp.",
  "z-missing-kept=4 asked, 0 kept",
  "z-arrived=ran 2 2 2 0 | processed 2",
  "z-arrived-says=obs_promo_absent: reapplied; obs_promo_page: reapplied",
  "z-arrived-kept=2 asked, 7 kept",
  "z-begun=ran 3 3 3 0 | processed 3",
  "z-begun-says=obs_promo_begun: promoted; obs_promo_gone: promoted; obs_promo_resumed: promoted",
  "z-begun-kept=3 asked, 14 kept",
  "z-begun-again=ran 3 3 3 0 | processed 3",
  "z-begun-again-says=obs_promo_begun: reapplied; obs_promo_gone: reapplied; obs_promo_resumed: reapplied",
  "z-begun-again-kept=3 asked, 0 kept",
  "z-behind=ran 3 3 3 0 | processed 3",
  "z-behind-says=obs_behind_changed: failed An import changed this source observation while it was being applied. Apply it again.; obs_behind_hash: failed An import changed this source observation while it was being applied. Apply it again.; obs_behind_mapping: failed An import changed this source observation while it was being applied. Apply it again.",
  "z-behind-reapplied=ran 1 1 0 0 | processed 1",
  "z-behind-reapplied-says=obs_behind_promoted: skipped Source observation is changed.",
  "z-behind-after=ran 2 2 2 0 | processed 2",
  "z-behind-after-says=obs_behind_changed: promoted; obs_behind_hash: promoted",
  "z-elsewhere=ran 7 7 7 0 | processed 7",
  "z-elsewhere-says=obs_elsewhere_absent: promoted; obs_elsewhere_drawn: promoted; obs_elsewhere_dropped: promoted; obs_elsewhere_page: promoted; obs_elsewhere_unavailable: promoted; obs_elsewhere_untyped: promoted; obs_elsewhere_webp: promoted",
  "z-elsewhere-kept=7 asked, 14 kept",
  "z-elsewhere-again=ran 7 7 7 0 | processed 7",
  "z-elsewhere-again-says=obs_elsewhere_absent: reapplied; obs_elsewhere_drawn: reapplied; obs_elsewhere_dropped: reapplied; obs_elsewhere_page: reapplied; obs_elsewhere_unavailable: reapplied; obs_elsewhere_untyped: reapplied; obs_elsewhere_webp: reapplied",
  "z-elsewhere-again-kept=7 asked, 7 kept",
];
