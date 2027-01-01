import { expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { CatalogItemId } from "../../../ids";
import { magicObservation } from "../tests/magic-provider-role-fixture";
import tcgdexCard from "./__fixtures__/tcgdex/normal.json";
import {
  all,
  asked,
  drained,
  moving,
  others,
  servicesOf,
  until,
  worked,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { unitKeyForCatalogProviderProfileVersion } from "./governance/catalog-integration-impact-analysis";
import {
  configuration,
  JOB_EVENTS,
  JOBS,
  lane,
  PENDING,
  roles,
  schemas,
  scopes,
  setup,
  UNITS,
  withProbe,
  type Settings,
} from "./integration-jobs-native-runner-parity.test-support";
import { sourceObservationTargetId } from "./promotion/promotion-target-identity";
import { drawn, english, EVENTS, made, startSides } from "./promotion-jobs-native-runner-parity.test-support";
import { sourceObservationStreamId } from "./source-observation-stream-identity";
import { tcgdexPokemonCardSourceObservationMappingContract as profile } from "./tcgdex-executable-mapping-contract";

const config = configuration();
/** Where this lane has its jobs. The scopes it tells are looked at apart, for they say when. */
const LANE = {
  name: lane,
  tables: { jobs: JOBS, events: JOB_EVENTS, units: UNITS, scopes: "catalog_scope_sync_state" },
  copies: [schemas[0], schemas[3]] as readonly [string, string],
  role: roles[0] as string,
  pending: PENDING,
};
const NOW = "current-active-profile";
const ORIGINAL = "original-source-profile";
const RUN = "run_reapplied";

it.skipIf(!config?.maker)(
  "brings promoted observations up to date natively with the incumbent's selection, Items, refusals, appended events, saved progress, results and scope state",
  async () => {
    if (!config) throw new Error("missing catalog integration jobs fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const sides = await startSides();
    // Both ask only this machine for pictures.
    const asks = globalThis.fetch;
    const asking = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((url, init) => asks(sides.ofIncumbent.address(String(url)), init));
    const receipts: string[] = [];
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      await withProbe(config, fixture.passwords, "http://127.0.0.1:1", async (start) => {
        const bench = await made(config, pools.admin, fixture, sides, start as never, receipts, LANE);
        const {
          native,
          control,
          inc,
          servicesUnder,
          services,
          picturing,
          labels,
          copy,
          plainly,
          project,
          version,
          keep,
          pokemon,
          outcomes,
          note,
          probe,
          asleep,
          working,
          hinder,
          unhinder,
          against,
          lapse,
          at,
          unitStates,
          incumbent,
          tcgdex,
          withdraw,
          restore,
          reserve,
        } = bench;

        /** Both lanes, and that they told the scopes the same. */
        const agreed = async () => expect(await scopes(native)).toEqual(await scopes(inc));
        const both = async (...given: Parameters<typeof bench.both>) => {
          await bench.both(...given);
          await agreed();
        };
        const pictured = async (...given: Parameters<typeof bench.pictured>) => {
          await bench.pictured(...given);
          await agreed();
        };
        const unit = unitKeyForCatalogProviderProfileVersion(await version(profile));
        /** A job over what a scope selects now. */
        const reapply = async (
          scope: JsonObject = {},
          {
            mode = NOW,
            run,
            by = services,
          }: { mode?: typeof NOW | typeof ORIGINAL; run?: string; by?: typeof services } = {},
        ) => {
          await project();
          const { jobId } = await by.sourceObservations.enqueueIntegrationJob({
            action: "reapply",
            scope: { provider: "tcgdex", ...scope } as never,
            reapplyProfileMode: mode,
            syncRunId: run ?? null,
            context: asked,
          });
          return jobId;
        };
        /** Has a job, its units or both say something else. */
        const resay = async (job: string, said: JsonObject, tables: readonly string[] = [JOBS, UNITS]) => {
          for (const table of tables)
            await inc.query(`UPDATE ${table} SET payload=payload||$2::text::jsonb WHERE job_id=$1`, [
              job,
              JSON.stringify(said),
            ]);
        };
        const itemOf = (id: string) => sourceObservationTargetId(id) as CatalogItemId;
        const promoted = async (id: string, by = services) => {
          await by.sourceObservations.promoteObservation({ observationId: id, context: others });
          await project();
          return id;
        };
        const onItem = (id: string, command: Parameters<typeof services.items.commandHandler>[0]["command"]) =>
          services.items.commandHandler({ streamId: "catalog.item-" + itemOf(id), command, context: others });
        const retitled = (id: string) =>
          onItem(id, {
            type: "ReviseCatalogItemMetadata",
            languageCode: "en",
            title: english("Theirs"),
            subtitle: english(""),
            description: english(""),
          });
        /** A promoted card whose Item somebody has renamed since, which a reapply has something to do for. */
        const edited = async (id: string, number: string) => {
          await promoted(await pokemon(id, number));
          await retitled(id);
        };
        /** Later jobs select nothing of what there is now. */
        const aside = () => plainly("DELETE FROM catalog_source_observations");
        /** A card of another set and series. */
        const elsewhere = (id: string, number: string, set: string, given: JsonObject = {}) =>
          pokemon(id, number, {
            set: { id: set, name: "Set " + set },
            seriesId: "swsh",
            seriesName: "Sword & Shield",
            mergeIdentity: { ...tcgdexCard.mergeIdentity, setId: set, cardNumber: number },
            catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: `${set}-${number}`, setId: set },
            ...given,
          });
        const line = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
          (await all(db, sql, values)).map((row) => String(row.line)).join("; ");
        const state = async (db: PgQueryable, job: string) =>
          (
            await line(
              db,
              `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),error_message,
                  (SELECT string_agg(key||' '||value,' ' ORDER BY key)
                    FROM jsonb_each_text(CASE jsonb_typeof(result) WHEN 'object' THEN result-'outcomes' END) WHERE value<>'0')) AS line
                FROM ${JOBS} WHERE job_id=$1`,
              [job],
            )
          ).replaceAll(job, "itself");
        /** What each stream got since a position. */
        const appended = (db: PgQueryable, from: number) =>
          all(
            db,
            `SELECT stream_id,stream_version,event_type FROM (${EVENTS}) AS made
              WHERE stream_id NOT LIKE 'catalog.promotion-target-%' ORDER BY stream_id,stream_version`,
            [from],
          );
        /**
         * Both lanes over a job that has no units, whose turns the incumbent works through itself. The native lane
         * gives it units, so only what came of them is the same.
         */
        const refilled = async (tag: string, job: string, settings: Settings = {}) => {
          await inc.query(`DELETE FROM ${UNITS} WHERE job_id=$1`, [job]);
          // Their units are not on their way any more.
          await inc.query(`UPDATE ${JOBS} SET created_at=created_at-interval '10 minutes' WHERE job_id=$1`, [job]);
          await project();
          await copy();
          const last = "SELECT COALESCE(max(global_position),0)::int AS at FROM event_store_events";
          const from = Number((await all(inc, last))[0]!.at);
          const first = await worked(() => probe({ settings }));
          const waiting = (await unitStates(native, job)).split(", ").filter(Boolean).length;
          const receipt = await worked(() => probe({ settings }));
          let turns = 0;
          do {
            // It waits before it takes a job up again.
            await inc.query(`UPDATE ${JOBS} SET next_eligible_at=now() WHERE job_id=$1`, [job]);
            turns += Number(/\d+/u.exec(await incumbent(servicesUnder(settings)))![0]);
          } while ((await line(inc, `SELECT status AS line FROM ${JOBS} WHERE job_id=$1`, [job])) === "queued");
          note(tag, first, `${waiting} units`, receipt, `${turns} turns`);
          const [said, says] = [await outcomes(native, job), await outcomes(inc, job)];
          note(tag + "-says", await state(native, job), said, ...(said === says ? [] : [says]));
          console.info(receipts.slice(-2).join("\n"));
          expect(await state(native, job)).toBe(await state(inc, job));
          expect(said).toBe(says);
          expect(await appended(native, from)).toEqual(await appended(inc, from));
          await agreed();
        };

        const cases: Readonly<Record<string, () => Promise<void>>> = {
          async "a: what a scope selects"() {
            await promoted(await pokemon("obs_plain", "1"));
            await promoted(await pokemon("obs_plain_too", "2"));
            await promoted(await elsewhere("obs_series", "3", "swsh1"));
            await promoted(await elsewhere("obs_series_too", "4", "swsh2"));
            await promoted(await elsewhere("obs_japanese", "5", "swsh1", { languageCode: "ja" }));
            await pokemon("obs_waiting", "6");
            const print = magicObservation("scryfall-card-print", { collectorNumber: "901" });
            const plain = { ...print.normalized, imageUrls: [], externalCatalogItemReferences: [] };
            const magic = await keep({ ...print, normalized: plain as unknown as typeof print.normalized });
            labels.set(await promoted(magic), "magic");
            const set = String((plain as { setName?: unknown }).setName);
            for (const [name, member] of Object.entries({
              payload: 'source_payload=source_payload||\'{"productLineId":"3"}\'',
              detail: 'source_payload=source_payload||\'{"detail":{"productLineId":"3"}}\'',
              normalized: 'normalized=normalized||\'{"productLineId":"3"}\'',
              identity: "normalized=jsonb_set(normalized,'{mergeIdentity,productLineId}','\"3\"')",
              other: 'normalized=normalized||\'{"productLineId":"4"}\'',
            })) {
              const id = await promoted(await elsewhere("obs_line_" + name, "7", "line" + name));
              await inc.query(`UPDATE catalog_source_observations SET ${member} WHERE observation_id=$1`, [id]);
            }
            const selections: Readonly<Record<string, JsonObject>> = {
              provider: {},
              language: { language: "ja" },
              series: { seriesId: "swsh" },
              set: { setId: "sv01" },
              "set-in-capitals": { setId: "SWSH1" },
              "set-by-name": { setId: "set swsh2" },
              line: { productLineId: "3" },
              unit: { ingestionUnitKey: unit, setId: "sv01" },
              several: { language: "en", seriesId: "swsh", setId: "swsh1" },
              nothing: { setId: "sv99" },
            };
            for (const [tag, scope] of Object.entries(selections)) await refilled("a-" + tag, await reapply(scope));
            await both("a-units", await reapply());
            const original = { mode: ORIGINAL } as const;
            const scryfall = { provider: "scryfall", setId: set };
            await refilled("a-other-provider", await reapply(scryfall, original));
            // Only a set of TCGdex is found in any case.
            const swapped = set === set.toUpperCase() ? set.toLowerCase() : set.toUpperCase();
            await refilled("a-other-case", await reapply({ ...scryfall, setId: swapped }, original));
            await refilled("a-everything", await reapply({ provider: null }, original));
            await both("a-everything-units", await reapply({ provider: null }, original));
            // A unit of a provider takes what its version maps, but not when each goes by its own version.
            const ofUnit = { ingestionUnitKey: unit, setId: "sv01" };
            const ofItsKind = await reapply(ofUnit);
            await inc.query(
              `UPDATE catalog_source_observations SET normalized=jsonb_set(normalized,'{kind}','"another"') WHERE observation_id='obs_plain'`,
            );
            await refilled("a-of-its-kind", ofItsKind);
            await refilled("a-of-each-kind", await reapply(ofUnit, original));
            await aside();
          },

          async "b: observations of every kind"() {
            for (const [number, id] of [
              "obs_same",
              "obs_edited",
              "obs_changed",
              "obs_archived",
              "obs_itemless",
              "obs_outdated",
              "obs_streamless",
              "obs_gone",
            ].entries())
              await promoted(await pokemon(id, "10" + number));
            await retitled("obs_edited");
            await onItem("obs_archived", { type: "ArchiveCatalogItem" });
            const job = await reapply();
            // What happened after it was asked for.
            await pokemon("obs_changed", "102", {
              card: { ...tcgdexCard.card, localId: "102", illustrator: "Another" },
              catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: "sv01-102", revision: "Another" },
            });
            await project();
            for (const [id, change] of [
              ["obs_itemless", "promoted_catalog_item_id=NULL"],
              ["obs_outdated", "external_key='another-since'"],
            ])
              await inc.query(`UPDATE catalog_source_observations SET ${change} WHERE observation_id='${id}'`);
            await inc.query("DELETE FROM catalog_source_observations WHERE observation_id='obs_gone'");
            for (const table of ["event_store_events", "event_store_streams"])
              await plainly(`DELETE FROM ${table} WHERE stream_id=$1`, ["catalog.item-" + itemOf("obs_streamless")]);
            await both("b-states", job);
            await retitled("obs_same");
            await retitled("obs_edited");
            await both("b-original", await reapply({}, { mode: ORIGINAL }));
            await aside();
          },

          async "c: jobs that cannot be done as they say"() {
            await promoted(await pokemon("obs_said", "120"));
            const snapshot = {
              providerKey: profile.providerKey,
              profileKey: profile.profileKey,
              profileVersion: profile.profileVersion,
              ingestionUnitKey: unit,
            };
            const gone = { profileSnapshot: { ...snapshot, profileVersion: "0" } };
            const strange = { profileSnapshot: { ...snapshot, ingestionUnitKey: "another:unit:key" } };
            for (const [tag, said, tables] of [
              ["its-job", { profileSnapshot: null, reapplyProfileMode: null }, [UNITS]],
              ["none", { profileSnapshot: null }],
              ["modeless", { reapplyProfileMode: null }],
              ["other-mode", { reapplyProfileMode: "another" }],
              ["gone", gone],
              ["other-unit", strange],
            ] as readonly (readonly [string, JsonObject, (readonly string[])?])[]) {
              const job = await reapply();
              await resay(job, said, tables);
              await both("c-" + tag, job);
            }
            for (const [tag, said] of Object.entries<JsonObject>({
              modeless: { reapplyProfileMode: null },
              gone,
              "other-unit": strange,
            })) {
              const job = await reapply({ ingestionUnitKey: unit });
              await resay(job, said, [JOBS]);
              await refilled("c-unitless-" + tag, job);
            }
            const contextless = await reapply();
            await inc.query(`UPDATE ${JOBS} SET event_context=NULL WHERE job_id=$1`, [contextless]);
            await both("c-contextless", contextless);
            const [byProvider, readOnly] = [
              { CATALOG_INTEGRATION_REAPPLY_DISABLED: "tcgdex" },
              { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only" },
            ];
            for (const [tag, settings] of Object.entries<Settings>({
              provider: byProvider,
              unit: { CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED: unit },
              mode: readOnly,
            }))
              await both("c-stopped-" + tag, await reapply(), { settings });
            await refilled("c-unitless-stopped-provider", await reapply(), byProvider);
            await refilled("c-unitless-stopped-mode", await reapply(), readOnly);
            const waiting = await reapply();
            await both("c-stopped-worker", waiting, { settings: { CATALOG_INTEGRATION_WORKER_MODE: "disabled" } });
            await both("c-started-again", waiting);
            // Each goes by its own version, whether or not that is active.
            const withdrawn = await reapply({}, { mode: ORIGINAL });
            await withdraw(profile);
            await both("c-withdrawn", withdrawn);
            await restore(profile);
            await aside();
          },

          async "d: jobs without units"() {
            const outcome = (id: string, status: string) => ({
              ...{ providerKey: "tcgdex", languageCode: "", expansionId: id, status, observed: 0 },
              ...{ reapplied: status === "reapplied" ? 1 : 0, reason: null },
            });
            const holding = async (job: string, ...held: JsonObject[]) => {
              const counts = { requested: 4, imported: 0, observed: 0, reapplied: 0, skipped: 0, failed: 0 };
              const result = JSON.stringify({ ...counts, outcomes: held });
              const total = `progress=jsonb_set(progress,'{total}','${counts.requested}')`;
              await inc.query(`UPDATE ${JOBS} SET result=$2::text::jsonb,${total} WHERE job_id=$1`, [job, result]);
            };
            const child = { provider: "tcgdex", ingestionUnitKey: unit, setId: "sv01" };
            const selected = {
              ...{ providerKey: "tcgdex", unitKey: unit, displayName: "TCGdex cards", role: "primary" },
              ...{ requirement: "required", profileContentDigest: "digest", childExecutionScope: child },
            };
            const scope = {
              ...{ productDomain: "Trading-Card", productForm: null, languageCode: "en" },
              reference: { kind: "set", scopeRecordId: "scope_sv01" },
            };
            await inc.query(
              `INSERT INTO ${JOBS} (job_id,job_kind,status,payload,progress,event_context,attempt_count,next_eligible_at,created_at,updated_at,completed_at)
                VALUES ($1,'catalog-sync-scope','completed',$2::text::jsonb,'{}',$3::text::jsonb,1,now(),now(),now(),now())`,
              [RUN, JSON.stringify({ scope, selectedUnits: [selected] }), JSON.stringify(asked)],
            );
            const ofRun = () => reapply(child, { run: RUN });
            await refilled("d-nothing", await ofRun());
            await promoted(await pokemon("obs_done", "130"));
            await promoted(await pokemon("obs_left", "131"));
            const some = await ofRun();
            await holding(some, outcome("obs_done", "failed"), outcome("obs_before", "reapplied"));
            await refilled("d-some-done", some);
            const done = await ofRun();
            await holding(done, outcome("obs_done", "failed"), outcome("obs_left", "reapplied"));
            await refilled("d-all-done", done);
            await refilled("d-stopped", await ofRun(), { CATALOG_INTEGRATION_REAPPLY_DISABLED: "tcgdex" });
            await both("d-with-units", await ofRun());
            // The state of a scope is told of imports only.
            expect(await scopes(native)).toEqual([]);
            // One whose unit has ended and left it no outcome.
            const lost = await reapply();
            await inc.query(
              `UPDATE ${UNITS} SET state='completed',completed_at=now(),attempt_count=1 WHERE job_id=$1 AND unit_id='obs_done'`,
              [lost],
            );
            await copy();
            note("d-lost", await worked(() => probe()), await worked(() => probe()), await state(native, lost));
            note("d-lost-says", await outcomes(native, lost));
            await inc.query(`DELETE FROM ${UNITS} WHERE job_id=$1`, [lost]);
            await inc.query(`UPDATE ${JOBS} SET status='completed',completed_at=now() WHERE job_id=$1`, [lost]);
            // One that is looked at while whoever asked for it still writes its units.
            const early = await reapply();
            await copy();
            const written = "SELECT json_agg(u)::text AS units FROM " + UNITS + " u WHERE job_id=$1";
            const [{ units: given } = {}] = await all(native, written, [early]);
            await native.query(`DELETE FROM ${UNITS} WHERE job_id=$1`, [early]);
            await native.query(`CREATE FUNCTION linger() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN IF NEW.unit_id='obs_left' THEN PERFORM pg_sleep(3); END IF; RETURN NEW; END $$`);
            await native.query(
              `CREATE TRIGGER lingers BEFORE INSERT ON ${UNITS} FOR EACH ROW EXECUTE FUNCTION linger()`,
            );
            const writing = native.query(
              `INSERT INTO ${UNITS} SELECT * FROM json_populate_recordset(NULL::${UNITS},$1::text::json) ORDER BY unit_id`,
              [given],
            );
            await until("units on their way", asleep);
            const meanwhile = await probe();
            const { rowCount } = await writing;
            await native.query("DROP FUNCTION linger() CASCADE");
            note("d-early-meanwhile", meanwhile, `${rowCount} units`, await unitStates(native, early));
            note("d-early", await worked(() => probe()), await incumbent());
            expect(await state(native, early)).toBe(await state(inc, early));
            expect(await outcomes(native, early)).toBe(await outcomes(inc, early));
            // More than the incumbent does in one turn.
            for (let number = 0; number < 12; number++)
              await promoted(await pokemon("obs_many_" + number, String(240 + number)));
            await refilled("d-many", await reapply());
            await aside();
          },
          async "e: workers that stop"() {
            const step = "source-observation.promotion-plan-recorded";
            for (const [number, name] of ["catalog-item.metadata-revised", step].entries()) {
              await edited("obs_killed_" + number, "15" + number);
              const killed = await reapply();
              await both(`e-killed-${number}`, killed, {
                async meanwhile() {
                  await at(name, 2);
                  const dying = start();
                  await until("a step under way", asleep);
                  await dying.crash();
                  await until("the end of its session", async () => !(await working()));
                  await unhinder([native]);
                  note(`e-killed-${number}-meanwhile`, await unitStates(native, killed));
                  await control.query("UPDATE platform_control_leases SET expires_at=now()");
                  await lapse();
                  return worked(() => probe());
                },
              });
              await aside();
            }
            await edited("obs_deposed", "160");
            const deposed = await reapply();
            await both("e-deposed", deposed, {
              async meanwhile() {
                await at(step, 3);
                const losing = start();
                await until("a step under way", asleep);
                await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
                await control.query(
                  "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
                );
                note("e-deposed-meanwhile", await losing.receipt(), await unitStates(native, deposed));
                await unhinder([native]);
                await control.query("DELETE FROM platform_control_leases");
                await lapse();
                return worked(() => probe());
              },
            });
            await aside();
            /** The native lane, stopped after the first of two units while another looks on. */
            const halting = async (tag: string, job: string) => {
              await at(step, 1);
              const stopping = start();
              await until("a step under way", asleep);
              note(tag + "-another", await probe({ owner: "another-worker" }));
              stopping.stop();
              note(tag + "-meanwhile", await stopping.receipt(), await unitStates(native, job));
              await unhinder([native]);
            };
            // Either lane goes on where the other left a job.
            const rest = {
              natively: () => worked(() => probe()),
              "by-the-incumbent": () => drained(servicesOf(native), control, { name: lane }),
            };
            for (const [number, [tag, finish]] of Object.entries(rest).entries()) {
              await edited("obs_halted_" + number, "161" + number);
              await edited("obs_waiting_" + number, "162" + number);
              const halted = await reapply();
              await both("e-halted-ended-" + tag, halted, {
                async meanwhile() {
                  await halting("e-halted-ended-" + tag, halted);
                  return finish();
                },
              });
              await aside();
            }
            await edited("obs_handed", "165");
            await edited("obs_handed_waiting", "166");
            const handed = await reapply();
            await both("e-handed-over", handed, {
              async meanwhile() {
                // The incumbent is stopped between the two units.
                const second = (state: string) =>
                  native.query(`UPDATE ${UNITS} SET state=$2 WHERE job_id=$1 AND unit_id='obs_handed_waiting'`, [
                    handed,
                    state,
                  ]);
                await second("completed");
                note("e-handed-over-meanwhile", await drained(servicesOf(native), control, { name: lane }));
                await second("queued");
                return worked(() => probe());
              },
            });
            await aside();
            // One whose claims are lost each time is given up.
            await edited("obs_lost", "167");
            const lost = await reapply({ language: "en" });
            await inc.query(
              `UPDATE ${UNITS} SET state='running',attempt_count=10,claim_owner_id='other-worker',claim_token='durable-job-claim_lost~9',claimed_until=now()-interval '1 hour' WHERE job_id=$1`,
              [lost],
            );
            await copy();
            note("e-lost", await worked(() => probe()), await unitStates(native, lost), await outcomes(native, lost));
            note("e-lost-incumbent", await incumbent(), await unitStates(inc, lost));
            await aside();
          },

          async "f: observations that others change, and a database that refuses"() {
            await edited("obs_theirs", "170");
            const rejected = await reapply();
            const rejects = moving(
              sourceObservationStreamId("obs_theirs"),
              "catalog.source-observation.rejected",
              { reason: "Theirs." },
              "evt_theirs_obs_theirs",
            );
            await both("f-rejected", rejected, {
              async meanwhile() {
                note("f-rejected-meanwhile", await against(native, ...rejects, () => probe()));
                await lapse();
                return worked(() => probe());
              },
              theirs: () => against(inc, ...rejects, incumbent),
            });
            await aside();
            const refuses = (code: string) =>
              `IF NEW.event_type='catalog.catalog-item.metadata-revised' THEN RAISE EXCEPTION 'out of the way' USING ERRCODE='${code}'; END IF`;
            await edited("obs_hindered", "171");
            const hindered = await reapply();
            await both("f-hindered", hindered, {
              async meanwhile() {
                await hinder(refuses("55P03"), [native]);
                note("f-hindered-meanwhile", await probe(), await unitStates(native, hindered));
                await unhinder([native]);
                await lapse();
                return worked(() => probe());
              },
            });
            await retitled("obs_hindered");
            const refused = await reapply();
            await copy();
            await hinder(refuses("P0001"), [native, inc]);
            note("f-refused", await worked(() => probe()), await outcomes(native, refused));
            note("f-refused-incumbent", await incumbent(), await outcomes(inc, refused));
            await unhinder([native, inc]);
            await aside();
          },

          async "g: reserved categories and pictures"() {
            for (const [number, label] of ["open", "committed"].entries()) {
              await promoted(await pokemon("obs_" + label, "18" + number));
              const [category] = await all(
                inc,
                "SELECT payload->>'categoryId' AS id FROM event_store_events WHERE stream_id=$1 AND event_type='catalog.catalog-item.category-assigned'",
                ["catalog.item-" + itemOf("obs_" + label)],
              );
              await onItem("obs_" + label, {
                type: "RemoveCatalogItemFromCategory",
                categoryId: category!.id as never,
              });
              // It is reserved out of its category, which a reapply puts it in again.
              await reserve(itemOf("obs_" + label), label, label.toUpperCase());
            }
            await both("g-reserved", await reapply());
            await aside();
            const webp = { type: "image/webp" };
            for (const [number, name] of ["kept", "redrawn", "lost"].entries()) {
              const picture = tcgdex("en/re-" + name, { ...webp, body: await drawn(51 + number, "webp") });
              await promoted(await pokemon("obs_picture_" + name, "19" + number, picture), picturing);
            }
            tcgdex("en/re-redrawn", { ...webp, body: await drawn(55, "webp") });
            tcgdex("en/re-lost", { status: 404 });
            await pictured("g-pictures", await reapply({}, { by: picturing }));
            await both("g-unstored", await reapply());
            await aside();
          },

          async "h: an import and a reapply at once"() {
            await edited("obs_beside", "200");
            const beside = await reapply();
            const { jobId: retired } = await services.sourceObservations.enqueueIntegrationJob({
              action: "import",
              scope: { provider: "tcgdex", setId: "sv01", setName: "Set" } as never,
              syncRunId: null,
              context: asked,
            });
            await resay(retired, { scope: { provider: "tcgplayer", setId: "sv01" } }, [JOBS]);
            await copy();
            note("h-beside", await worked(() => probe()), await incumbent());
            // The import goes first, though it was asked for last.
            const first = `SELECT CASE WHEN (SELECT completed_at FROM ${JOBS} WHERE job_id=$1)<min(completed_at)
              THEN 'the import' ELSE 'the unit' END AS line FROM ${UNITS} WHERE job_id=$2`;
            note("h-first", await line(native, first, [retired, beside]), await line(inc, first, [retired, beside]));
            for (const [tag, job] of Object.entries({ import: retired, reapply: beside })) {
              const [said, says] = [await state(native, job), await state(inc, job)];
              note("h-" + tag, said);
              expect(said).toBe(says);
            }
            expect(await outcomes(native, beside)).toBe(await outcomes(inc, beside));
            await agreed();
          },
        };
        const only = process.env.CATALOG_INTEGRATION_JOBS_RUNNER_CASES?.split(",").filter(Boolean);
        for (const [name, run] of Object.entries(cases)) {
          if (only?.length && !only.includes(name.charAt(0))) continue;
          await run();
          console.info(name);
        }
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      asking.mockRestore();
      for (const side of [sides.ofNative, sides.ofIncumbent]) await side.close();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native passes took, worked through, changed and could not do; what the incumbent processed.
const RECEIPTS: readonly string[] = [
  "a-provider=ran 0 0 0 0 | 10 units | ran 10 10 10 0 | 1 turns",
  "a-provider-says=completed completed 10/10 failed 3 reapplied 7 requested 10 | obs_japanese: reapplied; obs_line_detail: reapplied; obs_line_identity: failed promotion-target-source-projection-outdated; obs_line_normalized: failed promotion-target-source-projection-outdated; obs_line_other: failed promotion-target-source-projection-outdated; obs_line_payload: reapplied; obs_plain: reapplied; obs_plain_too: reapplied; obs_series: reapplied; obs_series_too: reapplied",
  "a-language=ran 0 0 0 0 | 1 units | ran 1 1 1 0 | 1 turns",
  "a-language-says=completed completed 1/1 reapplied 1 requested 1 | obs_japanese: reapplied",
  "a-series=ran 0 0 0 0 | 8 units | ran 8 8 8 0 | 1 turns",
  "a-series-says=completed completed 8/8 failed 3 reapplied 5 requested 8 | obs_japanese: reapplied; obs_line_detail: reapplied; obs_line_identity: failed promotion-target-source-projection-outdated; obs_line_normalized: failed promotion-target-source-projection-outdated; obs_line_other: failed promotion-target-source-projection-outdated; obs_line_payload: reapplied; obs_series: reapplied; obs_series_too: reapplied",
  "a-set=ran 0 0 0 0 | 2 units | ran 2 2 2 0 | 1 turns",
  "a-set-says=completed completed 2/2 reapplied 2 requested 2 | obs_plain: reapplied; obs_plain_too: reapplied",
  "a-set-in-capitals=ran 0 0 0 0 | 2 units | ran 2 2 2 0 | 1 turns",
  "a-set-in-capitals-says=completed completed 2/2 reapplied 2 requested 2 | obs_japanese: reapplied; obs_series: reapplied",
  "a-set-by-name=ran 0 0 0 0 | 1 units | ran 1 1 1 0 | 1 turns",
  "a-set-by-name-says=completed completed 1/1 reapplied 1 requested 1 | obs_series_too: reapplied",
  "a-line=ran 0 0 0 0 | 4 units | ran 4 4 4 0 | 1 turns",
  "a-line-says=completed completed 4/4 failed 2 reapplied 2 requested 4 | obs_line_detail: reapplied; obs_line_identity: failed promotion-target-source-projection-outdated; obs_line_normalized: failed promotion-target-source-projection-outdated; obs_line_payload: reapplied",
  "a-unit=ran 0 0 0 0 | 2 units | ran 2 2 2 0 | 1 turns",
  "a-unit-says=completed completed 2/2 reapplied 2 requested 2 | obs_plain: reapplied; obs_plain_too: reapplied",
  "a-several=ran 0 0 0 0 | 1 units | ran 1 1 1 0 | 1 turns",
  "a-several-says=completed completed 1/1 reapplied 1 requested 1 | obs_series: reapplied",
  "a-nothing=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "a-nothing-says=completed completed 0/0 | ",
  "a-units=ran 10 10 10 0 | processed 10",
  "a-units-says=obs_japanese: reapplied; obs_line_detail: reapplied; obs_line_identity: failed promotion-target-source-projection-outdated; obs_line_normalized: failed promotion-target-source-projection-outdated; obs_line_other: failed promotion-target-source-projection-outdated; obs_line_payload: reapplied; obs_plain: reapplied; obs_plain_too: reapplied; obs_series: reapplied; obs_series_too: reapplied",
  "a-other-provider=ran 0 0 0 0 | 1 units | ran 1 1 1 0 | 1 turns",
  "a-other-provider-says=completed completed 1/1 failed 1 requested 1 | magic: failed promotion-target-source-fingerprint-conflict",
  "a-other-case=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "a-other-case-says=completed completed 0/0 | ",
  "a-everything=ran 0 0 0 0 | 11 units | ran 11 11 11 0 | 2 turns",
  "a-everything-says=completed completed 11/11 failed 4 reapplied 7 requested 11 | magic: failed promotion-target-source-fingerprint-conflict; obs_japanese: reapplied; obs_line_detail: reapplied; obs_line_identity: failed promotion-target-source-projection-outdated; obs_line_normalized: failed promotion-target-source-projection-outdated; obs_line_other: failed promotion-target-source-projection-outdated; obs_line_payload: reapplied; obs_plain: reapplied; obs_plain_too: reapplied; obs_series: reapplied; obs_series_too: reapplied",
  "a-everything-units=ran 11 11 11 0 | processed 11",
  "a-everything-units-says=magic: failed promotion-target-source-fingerprint-conflict; obs_japanese: reapplied; obs_line_detail: reapplied; obs_line_identity: failed promotion-target-source-projection-outdated; obs_line_normalized: failed promotion-target-source-projection-outdated; obs_line_other: failed promotion-target-source-projection-outdated; obs_line_payload: reapplied; obs_plain: reapplied; obs_plain_too: reapplied; obs_series: reapplied; obs_series_too: reapplied",
  "a-of-its-kind=ran 0 0 0 0 | 1 units | ran 2 2 2 0 | 1 turns",
  "a-of-its-kind-says=completed completed 2/2 reapplied 1 requested 2 | obs_plain_too: reapplied",
  "a-of-each-kind=ran 0 0 0 0 | 2 units | ran 2 2 2 0 | 1 turns",
  "a-of-each-kind-says=completed completed 2/2 failed 1 reapplied 1 requested 2 | obs_plain: failed Catalog promotion for provider 'tcgdex' requires a Catalog Item source observation. Normalized kind 'another' is not promotable.; obs_plain_too: reapplied",
  "b-states=ran 8 8 7 0 | processed 8",
  "b-states-says=obs_archived: failed promotion-target-inactive; obs_changed: skipped Source observation is changed.; obs_edited: reapplied; obs_gone: failed Source observation was not found.; obs_itemless: failed Promoted source observation is missing its Catalog Item.; obs_outdated: failed promotion-target-source-projection-outdated; obs_same: reapplied; obs_streamless: failed promotion-target-missing-recorded-target",
  "b-original=ran 6 6 6 0 | processed 6",
  "b-original-says=obs_archived: failed promotion-target-inactive; obs_edited: reapplied; obs_itemless: failed Promoted source observation is missing its Catalog Item.; obs_outdated: failed promotion-target-source-projection-outdated; obs_same: reapplied; obs_streamless: failed promotion-target-missing-recorded-target",
  "c-its-job=ran 1 1 1 0 | processed 1",
  "c-its-job-says=obs_said: reapplied",
  "c-none=ran 1 1 1 0 | processed 1",
  "c-none-says=obs_said: reapplied",
  "c-modeless=ran 1 1 1 0 | processed 1",
  "c-modeless-says=obs_said: failed Source Observation reapply job itself is missing reapply profile mode.",
  "c-other-mode=ran 1 1 1 0 | processed 1",
  "c-other-mode-says=obs_said: failed Source Observation reapply job itself is missing reapply profile mode.",
  "c-gone=ran 1 1 1 0 | processed 1",
  "c-gone-says=obs_said: failed Catalog provider profile version tcgdex@0 from the integration job snapshot was not found.",
  "c-other-unit=ran 1 1 1 0 | processed 1",
  "c-other-unit-says=obs_said: failed Catalog provider profile version tcgdex@2026.06.03 from the integration job snapshot was not found.",
  "c-unitless-modeless=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "c-unitless-modeless-says=failed failed 0/1 Source Observation reapply job itself is missing reapply profile mode. | ",
  "c-unitless-gone=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "c-unitless-gone-says=failed failed 0/1 Catalog provider profile version tcgdex@0 from the integration job snapshot was not found. | ",
  "c-unitless-other-unit=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "c-unitless-other-unit-says=failed failed 0/1 Catalog provider profile version tcgdex@2026.06.03 from the integration job snapshot was not found. | ",
  "c-contextless=ran 1 1 1 0 | processed 1",
  "c-contextless-says=obs_said: failed Source Observation integration job is missing event context.",
  "c-stopped-provider=ran 1 1 1 0 | processed 1",
  "c-stopped-provider-says=obs_said: failed Catalog integration reapply is disabled for the configured provider scope.",
  "c-stopped-unit=ran 1 1 1 0 | processed 1",
  "c-stopped-unit-says=obs_said: failed Catalog integration reapply is disabled for the configured ingestion-unit scope.",
  "c-stopped-mode=ran 1 1 1 0 | processed 1",
  "c-stopped-mode-says=obs_said: failed Catalog Integration Control Plane read-only mode is active.",
  "c-unitless-stopped-provider=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "c-unitless-stopped-provider-says=failed failed 0/1 Catalog integration reapply is disabled for the configured provider scope. | ",
  "c-unitless-stopped-mode=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "c-unitless-stopped-mode-says=failed failed 0/1 Catalog Integration Control Plane read-only mode is active. | ",
  "c-stopped-worker=not due | processed 0",
  "c-stopped-worker-says=",
  "c-started-again=ran 1 1 1 0 | processed 1",
  "c-started-again-says=obs_said: reapplied",
  "c-withdrawn=ran 1 1 1 0 | processed 1",
  "c-withdrawn-says=obs_said: reapplied",
  "d-nothing=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "d-nothing-says=completed completed 0/0 | ",
  "d-some-done=ran 0 0 0 0 | 1 units | ran 2 2 2 0 | 1 turns",
  "d-some-done-says=completed completed 4/4 failed 1 reapplied 2 requested 4 | obs_before: reapplied; obs_done: failed; obs_left: reapplied",
  "d-all-done=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "d-all-done-says=completed completed 4/4 failed 1 reapplied 1 requested 4 | obs_done: failed; obs_left: reapplied",
  "d-stopped=ran 1 1 1 0 | 0 units | ran 0 0 0 0 | 1 turns",
  "d-stopped-says=failed failed 0/2 Catalog integration reapply is disabled for the configured provider scope. | ",
  "d-with-units=ran 2 2 2 0 | processed 2",
  "d-with-units-says=obs_done: reapplied; obs_left: reapplied",
  "d-lost=ran 2 2 2 0 | ran 0 0 0 0 | completed completed 2/2 reapplied 2 requested 2",
  "d-lost-says=obs_done: reapplied; obs_left: reapplied",
  "d-early-meanwhile=ran 0 0 0 0 | 2 units | obs_done queued 0, obs_left queued 0",
  "d-early=ran 2 2 2 0 | processed 2",
  "d-many=ran 0 0 0 0 | 14 units | ran 14 14 14 0 | 2 turns",
  "d-many-says=completed completed 14/14 reapplied 14 requested 14 | obs_done: reapplied; obs_left: reapplied; obs_many_0: reapplied; obs_many_10: reapplied; obs_many_11: reapplied; obs_many_1: reapplied; obs_many_2: reapplied; obs_many_3: reapplied; obs_many_4: reapplied; obs_many_5: reapplied; obs_many_6: reapplied; obs_many_7: reapplied; obs_many_8: reapplied; obs_many_9: reapplied",
  "e-killed-0-meanwhile=obs_killed_0 running 1",
  "e-killed-0=ran 1 1 1 0 | processed 1",
  "e-killed-0-says=obs_killed_0: reapplied",
  "e-killed-1-meanwhile=obs_killed_1 running 1",
  "e-killed-1=ran 1 1 1 0 | processed 1",
  "e-killed-1-says=obs_killed_1: reapplied",
  "e-deposed-meanwhile=lease lost | obs_deposed running 1",
  "e-deposed=ran 1 1 1 0 | processed 1",
  "e-deposed-says=obs_deposed: reapplied",
  "e-halted-ended-natively-another=contended",
  "e-halted-ended-natively-meanwhile=ran 1 1 1 0 | obs_halted_0 completed 1, obs_waiting_0 queued 0",
  "e-halted-ended-natively=ran 1 1 1 0 | processed 2",
  "e-halted-ended-natively-says=obs_halted_0: reapplied; obs_waiting_0: reapplied",
  "e-halted-ended-by-the-incumbent-another=contended",
  "e-halted-ended-by-the-incumbent-meanwhile=ran 1 1 1 0 | obs_halted_1 completed 1, obs_waiting_1 queued 0",
  "e-halted-ended-by-the-incumbent=processed 1 | processed 2",
  "e-halted-ended-by-the-incumbent-says=obs_halted_1: reapplied; obs_waiting_1: reapplied",
  "e-handed-over-meanwhile=processed 1",
  "e-handed-over=ran 1 1 1 0 | processed 2",
  "e-handed-over-says=obs_handed: reapplied; obs_handed_waiting: reapplied",
  "e-lost=ran 1 0 0 1 | obs_lost failed 11 | obs_lost: failed Source Observation integration reapply failed.",
  "e-lost-incumbent=processed 1 | obs_lost failed 11",
  "f-rejected-meanwhile=ran 1 1 1 0",
  "f-rejected=ran 0 0 0 0 | processed 1",
  "f-rejected-says=obs_theirs: failed This item changed while it was being promoted. Promote it again.",
  "f-hindered-meanwhile=ran 1 0 0 1 | obs_hindered queued 1",
  "f-hindered=ran 1 1 1 0 | processed 1",
  "f-hindered-says=obs_hindered: reapplied",
  "f-refused=ran 1 1 1 0 | obs_hindered: failed Source Observation integration reapply failed.",
  "f-refused-incumbent=processed 1 | obs_hindered: failed Failed to append events in a caller-owned Postgres transaction.",
  "g-reserved=ran 2 2 2 0 | processed 2",
  "g-reserved-says=obs_committed: reapplied; obs_open: reapplied",
  "g-pictures=ran 3 3 3 0 | processed 3",
  "g-pictures-says=obs_picture_kept: reapplied; obs_picture_lost: failed TCGdex asset request failed with 404 for https://assets.tcgdex.net/en/re-lost/high.webp.; obs_picture_redrawn: reapplied",
  "g-pictures-kept=3 asked, 7 kept",
  "g-unstored=ran 3 3 3 0 | processed 3",
  "g-unstored-says=obs_picture_kept: failed Catalog asset storage is required to promote source observation image assets.; obs_picture_lost: failed Catalog asset storage is required to promote source observation image assets.; obs_picture_redrawn: failed Catalog asset storage is required to promote source observation image assets.",
  "h-beside=ran 2 2 2 0 | processed 2",
  "h-first=the import | the import",
  "h-import=failed failed 1/1 TCGplayer server transport is retired; use the browser handoff.",
  "h-reapply=completed completed 1/1 reapplied 1 requested 1",
];
