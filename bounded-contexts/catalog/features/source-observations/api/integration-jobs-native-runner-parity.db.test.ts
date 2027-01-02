import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import {
  decideSourceObservation,
  evolveSourceObservation,
  initialSourceObservationState,
  type SourceObservationCommand,
  type SourceObservationEvent,
} from "../domain/domain";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateEvent,
} from "../domain/catalog-merge-candidate";
import {
  all,
  asked,
  channels,
  disturbances,
  drained,
  heads,
  jobs,
  mirrored,
  moving,
  others,
  schedules,
  servicesOf,
  under,
  until,
  worked as passes,
  type Pass,
  type Services,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { catalogMergeCandidateStreamId, sourceObservationStreamId } from "./source-observation-stream-identity";
import {
  name,
  lane,
  WORKER,
  JOBS,
  JOB_EVENTS,
  PENDING,
  heard,
  roles,
  schemas,
  RUN,
  UNIT,
  PICTURES,
  SET,
  CARD,
  type Settings,
  configuration,
  setup,
  type World,
  wait,
  startProvider,
  type ProbeInput,
  withProbe,
  card,
  page,
  cards,
  numberOf,
  observed,
  matched,
  events,
  decisions,
  scopes,
  PAID,
  paidFor,
} from "./integration-jobs-native-runner-parity.test-support";
import { gatherMergeCandidates } from "../tests/gathered-merge-candidates.test-support";
import { setsInOneFile } from "./integration-jobs-files-parity.test-support";
import { setsOfLorcana } from "./integration-jobs-lorcana-parity.test-support";
import { setsOfTcgdex, type ItemEvent } from "./integration-jobs-tcgdex-parity.test-support";
import { setsOfScrydex } from "./integration-jobs-scrydex-parity.test-support";
import { setsOfYugioh } from "./integration-jobs-yugioh-parity.test-support";

const config = configuration();
it.skipIf(!config)(
  "imports a provider's sets natively with the incumbent's requests, observations, refusals, saved progress, results, scope state, wakes and handback",
  async () => {
    if (!config) throw new Error("missing catalog integration jobs fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const provider = await startProvider();
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    // The incumbent's adapters ask through `fetch`.
    const asks = globalThis.fetch;
    vi.stubGlobal("fetch", (address: string | URL | Request, init?: RequestInit) => {
      const { host, pathname, search } = new URL(address instanceof Request ? address.url : address);
      return asks(`${provider.base}/${host}${pathname}${search}`, init);
    });
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const { tables, plainly, copy, elsewhere } = await mirrored(pools.admin, inc, [schemas[0], schemas[3]]);
      const services = new Map([
        [native, servicesOf(native)],
        [inc, servicesOf(inc)],
      ]);
      const deployed = await all(
        inc,
        tables
          .map(({ table }) => `SELECT '${table}' AS name WHERE EXISTS (SELECT FROM "${table}")`)
          .join(" UNION ALL "),
      );
      const emptied = tables.map(({ table }) => table).filter((table) => !deployed.some((row) => row.name === table));
      const gone = () => plainly(emptied.map((table) => `DELETE FROM "${table}"`).join(";"));

      /** Asks for an import of the set, or of what `scope` says, with what `payload` and `row` say of its job instead. */
      const imported = async (
        scope: JsonObject = { setId: "tsp", setName: "Time Spiral" },
        { run, payload, row }: { run?: string; payload?: JsonObject; row?: string } = {},
      ) => {
        const { jobId } = await services.get(inc)!.sourceObservations.enqueueIntegrationJob({
          action: "import",
          scope: { provider: "scryfall", ingestionUnitKey: UNIT, ...scope } as never,
          syncRunId: run ?? null,
          context: asked,
          // As a sync does after it looked at what its import spends.
          ...(scope.provider === "scrydex" ? { storeWithin: (store) => store(inc) } : {}),
        });
        const change = `UPDATE ${JOBS} SET payload=payload||$2::text::jsonb WHERE job_id=$1`;
        if (payload) await inc.query(change, [jobId, JSON.stringify(payload)]);
        if (row) await inc.query(`UPDATE ${JOBS} SET ${row} WHERE job_id=$1`, [jobId]);
        return jobId;
      };
      const observing = createAggregateCommandHandler({
        eventStore: createPostgresEventStore({ pool: inc }),
        codec: createPassthroughDomainEventCodec<SourceObservationEvent>(),
        initialState: () => initialSourceObservationState,
        evolve: evolveSourceObservation,
        decide: decideSourceObservation,
      });
      const onCard = async (id: string, command: JsonObject) => {
        const streamId = sourceObservationStreamId("scryfall_card_en_" + id);
        await observing.commandHandler({
          streamId,
          command: command as unknown as SourceObservationCommand,
          context: others,
        });
      };
      const no = { type: "RejectSourceObservation", reason: "Not a card." };
      const deciding = createAggregateCommandHandler({
        eventStore: createPostgresEventStore({ pool: inc }),
        codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
        initialState: () => initialCatalogMergeCandidateState,
        evolve: evolveCatalogMergeCandidate,
        decide: decideCatalogMergeCandidate,
      });
      const onCandidate = async (id: string, command: JsonObject) => {
        const streamId = catalogMergeCandidateStreamId(id);
        const given = command as unknown as CatalogMergeCandidateCommand;
        await deciding.commandHandler({ streamId, command: given, context: others });
      };
      /** Brings the rows up to what the streams say. */
      const project = () => drainLocalProjectionHandlerSets("catalog", inc, services.get(inc)!.projectors);
      /** Says that a provider's unit has the set of a scope. */
      const placed = async (scopeRecordId: string, given: JsonObject = {}) => {
        const mapping: JsonObject = {
          ...{ mapping_id: "map_" + randomUUID(), scope_record_id: scopeRecordId },
          ...{ provider_key: "scryfall", unit_key: UNIT, set_id: "TSP", set_name: "Time Spiral" },
          ...{ language_coordinates: { languageCode: "en" }, confidence: "exact", review_status: "accepted" },
          ...{ policy_version: "1", ...given },
        };
        const columns = Object.keys(mapping).join(",");
        await inc.query(
          `INSERT INTO catalog_provider_scope_mappings (${columns})
            SELECT ${columns} FROM jsonb_populate_record(NULL::catalog_provider_scope_mappings,$1::text::jsonb)`,
          [JSON.stringify(mapping)],
        );
      };
      /** The sync run that asked for an import of the set. */
      const asRun = async () => {
        const unit = {
          ...{ providerKey: "scryfall", unitKey: UNIT, displayName: "Scryfall cards", role: "primary" },
          ...{ requirement: "required", profileContentDigest: "digest" },
          childExecutionScope: {
            ...{ provider: "scryfall", ingestionUnitKey: UNIT, setId: "tsp", setName: "Time Spiral" },
          },
        };
        const scope = {
          ...{ productDomain: "Trading-Card", productForm: null, languageCode: "en" },
          reference: { kind: "set", scopeRecordId: "scope_tsp" },
        };
        await inc.query(
          `INSERT INTO ${JOBS} (job_id,job_kind,status,payload,progress,event_context,attempt_count,next_eligible_at,created_at,updated_at,completed_at)
            VALUES ($1,'catalog-sync-scope','completed',$2::text::jsonb,'{}',$3::text::jsonb,1,now(),now(),now(),now())`,
          [RUN, JSON.stringify({ scope, selectedUnits: [unit] }), JSON.stringify(asked)],
        );
      };

      const line = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        (await all(db, sql, values)).map((row) => String(row.line)).join("; ");
      const state = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',status,'attempt '||attempt_count,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),
            progress->>'status',error_message,(SELECT string_agg(key||' '||value,' ' ORDER BY key)
              FROM jsonb_each_text(CASE jsonb_typeof(result) WHEN 'object' THEN result-'outcomes' END) WHERE value<>'0')) AS line
            FROM ${JOBS} WHERE job_id=$1`,
          [job],
        );
      const outcomes = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',one->>'expansionId',one->>'status',one->>'observed',one->>'reason') AS line
            FROM ${JOBS},jsonb_array_elements(result->'outcomes') WITH ORDINALITY AS listed(one,at) WHERE job_id=$1 ORDER BY at`,
          [job],
        );
      /** What the lane appended of observations. */
      const facts = (db: PgQueryable) =>
        line(
          db,
          `SELECT regexp_replace(event_type,'^catalog\\.source-observation\\.','')||' '||count(*) AS line FROM event_store_events
            WHERE performed_by_user_id='usr_asker' AND ${observed} GROUP BY event_type ORDER BY event_type`,
        );
      const scope = (db: PgQueryable) =>
        line(
          db,
          `SELECT concat_ws(' ',state,last_operator_status,observed_count,changed_count,requested_count,failed_count,child_execution_scope->>'profileContentDigest',error_message) AS line
            FROM catalog_scope_sync_state`,
        );
      /** What the lane last wrote of each candidate, and to Items, from a time on. */
      const choices = (db: PgQueryable, from: string) =>
        line(
          db,
          `SELECT concat_ws(' ',split_part(event_type,'.',3),payload->>'status',(SELECT string_agg(
              CASE jsonb_typeof(one) WHEN 'string' THEN one#>>'{}' ELSE regexp_replace(one->>'observationId','^scryfall_card_en_','') END,'+' ORDER BY one::text)
              FROM jsonb_array_elements(COALESCE(payload->'snapshot'->'membership',payload->'releasedObservationIds')) AS one),
            (SELECT string_agg(one->>'code',' ' ORDER BY at) FROM jsonb_array_elements((payload->'snapshot'->'conflicts')||(payload->'snapshot'->'warnings'))
              WITH ORDINALITY AS listed(one,at)),payload->>'externalKey') AS line
            FROM (SELECT DISTINCT ON (stream_id,payload->>'externalKey') * FROM event_store_events
              WHERE performed_by_user_id='usr_asker' AND ${matched} AND recorded_at>$1::text::timestamptz
              ORDER BY stream_id,payload->>'externalKey',stream_version DESC) AS last ORDER BY 1`,
          [from],
        );
      const receipts: string[] = [];
      const note = (tag: string, ...said: string[]) => receipts.push(`${tag}=${said.join(" | ")}`);

      /** The other names observations gave, whose time is each lane's own where this import found them first. */
      const names = (db: PgQueryable) =>
        all(
          db,
          `SELECT to_jsonb(found)-'first_observed_at'-'updated_at' AS found,date_trunc('milliseconds',updated_at)=updated_at AS whole,
              CASE WHEN first_observed_at<updated_at THEN first_observed_at::text END AS before
            FROM catalog_source_observation_alias_candidates found ORDER BY alias_hash`,
        );
      const compared = [
        ...[JOBS, JOB_EVENTS, "event_store_events", "event_store_streams", "catalog_scope_sync_state"],
        "catalog_source_observation_alias_candidates",
        ...PAID,
      ];
      const none = (found: readonly Record<string, unknown>[]) => {
        for (const row of found) expect(Object.values(row)).not.toContain(false);
        return found;
      };
      /**
       * Equal but for the jobs, where the native lane's own history differs, and for when a name was found, where an
       * import that took several turns found it in more than one.
       */
      async function parity(whole = true, isOneTurn = true) {
        expect(none(await events(native))).toEqual(await events(inc));
        expect(none(await decisions(native))).toEqual(await decisions(inc));
        expect(none(await heads(native))).toEqual(await heads(inc));
        expect(none(await scopes(native))).toEqual(await scopes(inc));
        expect(await paidFor(native)).toEqual(await paidFor(inc));
        const called = async (db: PgQueryable) =>
          none(await names(db)).map((row) => (isOneTurn ? row : { ...row, before: null }));
        expect(await called(native)).toEqual(await called(inc));
        expect(await elsewhere(native, compared)).toEqual(await elsewhere(inc, compared));
        expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (!whole) return;
        // When a job that was given back is due again is each lane's own time.
        const due = async (db: PgQueryable) =>
          none(await jobs(db, JOBS)).map((job) => ({
            ...job,
            next_eligible_at: job.next_eligible_at === job.created_at,
          }));
        expect(await due(native)).toEqual(await due(inc));
        expect(await heard(native)).toEqual(await heard(inc, true));
      }
      const { asleep, working, hinder, unhinder } = disturbances(pools.admin, roles[0]);
      const ts = (
        db = inc,
        plane = otherControl,
        { by, ...options }: { worker?: string; signal?: AbortSignal; by?: Services } = {},
      ) => drained(by ?? services.get(db)!, plane, { worker: WORKER, ...options, name: lane });
      /** Every claim is over, and every wait. */
      const lapse = async (dbs: readonly PgQueryable[] = [native, inc]) => {
        const sql = `UPDATE ${JOBS} SET claimed_until=claimed_until-interval '1 day',next_eligible_at=next_eligible_at-interval '1 day'
            WHERE status IN ('queued','running')`;
        for (const db of dbs) await db.query(sql);
      };

      await withProbe(config, passwords, provider.base, async (start) => {
        /** A pass that does something is one that the worker would have asked for. */
        const probe = async (input?: ProbeInput) => {
          const waited = (await all(native, PENDING)).length > 0;
          const receipt = await start(input).receipt();
          if (/(?:^|; )ran [1-9]/u.test(receipt)) expect(waited, receipt).toBe(true);
          return receipt;
        };
        const worked = (input?: ProbeInput) => passes(() => probe(input));
        /** Both lanes until they are idle: what each did, asked and left. */
        const both = async (tag: string, job?: string, settings: Settings = {}) => {
          await copy();
          provider.heard();
          const did = await worked({ settings });
          const questions = provider.heard();
          const by = under(settings, () => servicesOf(inc));
          note(tag, did, await ts(inc, otherControl, { by }), await facts(native), `asked ${questions.length}`);
          expect(questions).toEqual(provider.heard());
          if (job) note(tag + "-says", await state(native, job), await outcomes(native, job));
          await parity();
        };

        await copy();
        const otherLease = { leaseName: "job:" + lane, ownerId: "other-worker", ttlMs: 30_000, renewIntervalMs: 1_500 };
        await tryRunWithRenewedLease(createPostgresWorkerLeasePort(control), otherLease, async () =>
          note("a-contended", await probe(), await ts(native, control)),
        );
        expect(await all(native, PENDING)).toEqual([]);
        await both("a-idle");
        note("a-interval", await probe({ interval: 300_000 }), await probe({ interval: 300_000 }));
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        console.info("a: contended, idle and not due");

        // A set of two pages: each finish, each language, what is missing and what is too long for one event.
        const next = "https://api.scryfall.com/cards/search?page=2&q=set%3Atsp";
        const several = [
          ...cards(27),
          card("c40", { finishes: ["etched", "foil", "nonfoil"], tcgplayer_etched_id: 77 }),
          card("c41", { finishes: ["foil"] }),
          card("c42", { finishes: ["etched"], tcgplayer_id: 9 }),
          card("c43", {
            ...{ lang: "ja", printed_name: "\u6642\u306e\u3089\u305b\u3093 \u{1f600}", name: "Zoe\u0308 \u00a0 " },
          }),
          card("c44", { rarity: null, artist: null, image_uris: null, tcgplayer_id: null, released_at: null }),
          card("c45", {
            name: "Forest",
            rarity: "common",
            type_line: "Basic Land \u2014 Forest",
            collector_number: "7a",
          }),
          card("c46", { notes: "\u00e9 long ".repeat(9_000) }),
          card("c47", { name: "Someone ".repeat(9_000) }),
          card("c48", { "9": 1, "10": 2, z: 1.5e21, a: 1e-7, big: 1234567890123456, nested: { "2": [], "1": {} } }),
        ];
        const rest = [card("c50"), card("c51"), card("c1", { artist: "Another" })];
        provider.says({ [SET]: page(several, next), [next]: page(rest) });
        await both("b-imported", await imported());
        // The same once more, then what changed meanwhile, on what a review left.
        await both("b-again", await imported());
        const plan = {
          ...{ promotionProfileKey: "mtg", promotionProfileVersion: "1", promotionPlanFingerprint: "sha256:plan" },
          promotedAt: "2026-10-09T00:00:00.000Z",
        };
        for (const id of ["c1", "c2"])
          await onCard(id, { type: "PromoteSourceObservation", catalogItemId: "itm_" + id, ...plan });
        await onCard("c4", { type: "PromoteSourceObservationReference", referenceRecordId: "ref_4", ...plan });
        await onCard("c5", no);
        const changed = several.map((one, i) => (i % 3 ? one : { ...one, set_name: "Time Spiral!" }));
        provider.says({ [SET]: page(changed) });
        await both("b-changed", await imported());
        await onCard("c4", { type: "DeferSourceObservation", reason: "Later.", deferredAt: plan.promotedAt });
        await both("b-changed-again", await imported());
        await gone();
        // One card by its id, the pictures of a set, and a set by its name alone.
        provider.says({
          [CARD + "c7"]: { body: JSON.stringify(card("c7")) },
          [SET]: page([
            card("c1"),
            card("c2", {
              ...{ image_uris: null, finishes: ["foil", "nonfoil"] },
              card_faces: [{ image_uris: { normal: "https://cards.fixture.invalid/front.jpg" } }, { image_uris: {} }],
            }),
          ]),
        });
        // No request can ask for one card today. A job that does is worked on as it says.
        const one = { provider: "scryfall", ingestionUnitKey: UNIT, productId: "c7" };
        await both("b-card", await imported(undefined, { payload: { scope: one } }));
        await both("b-pictures", await imported({ setId: "tsp", ingestionUnitKey: PICTURES }));
        await both("b-named", await imported({ setName: " tsp ", language: "ja" }));
        await gone();
        // One player's deck of a World Championship, a card of it by its id, what is no card of one, and the whole year:
        // by its code, by a search for two years, and in the answer for another set.
        const ofYear = (id: string, collector_number: string) => {
          const year = { set: "wc97", set_id: "set-wc97", set_name: "World Championship Decks 1997" };
          return card(id, { ...year, collector_number });
        };
        const [main, side, bio] = [ofYear("c60", "jk352"), ofYear("c61", "jk122sb"), ofYear("c62", "jk0a")];
        provider.says({
          [SET.replace("tsp", "wc97")]: page([main, ofYear("c63", "js122sb"), bio, ofYear("c64", "00"), side]),
          [SET]: page([card("c65"), main]),
          [CARD + "c61"]: { body: JSON.stringify(side) },
          [CARD + "c62"]: { body: JSON.stringify(bio) },
        });
        await both("b-deck", await imported({ setId: "wc97-jk" }));
        const byId = (productId: string) => ({ payload: { scope: { ...one, productId } } });
        await both("b-deck-card", await imported(undefined, byId("c61")));
        await both("b-deck-bio", await imported(undefined, byId("c62")));
        await both("b-deck-year", await imported({ setName: "WC97" }));
        await both("b-deck-years", await imported({ setName: "wc97,ptc" }));
        await both("b-deck-mixed", await imported({ setId: "tsp" }));
        await gone();
        // Printed names that nobody can read, and days that do not exist.
        const odd = (printed: string, day: string) =>
          page([
            card("c80", { lang: "ph", printed_name: printed }),
            card("c81", { lang: "qya", printed_name: "\ue000", finishes: ["foil", "nonfoil"] }),
            card("c82", { lang: "grc", printed_name: "\u0391", released_at: day }),
            card("c83", { lang: "zhs", printed_name: "\u65f6" }),
            card("c84", { lang: "ph" }),
            card("c85", { lang: "ph", printed_name: null, unreadable_printed_name: "theirs" }),
            card("c87", { released_at: "2006/10/06" }),
            card("c88", { released_at: "2006" }),
          ]);
        provider.says({ [SET]: odd("|DEACc.", "2006-02-30") });
        await both("b-unreadable", await imported());
        await both("b-unreadable-again", await imported());
        provider.says({ [SET]: odd("|DEACc,", "2006-02-28") });
        await both("b-unreadable-changed", await imported());
        await both("b-unreadable-pictures", await imported({ setId: "tsp", ingestionUnitKey: PICTURES }));
        await gone();
        console.info("b: sets, cards and pictures");

        // What the provider refuses, and how far a set came before it.
        const wrong: Readonly<Record<string, World>> = {
          "not-found": {},
          busy: { [SET]: { status: 429, body: "{}" } },
          "hung-up": { [SET]: { hangsUp: true } },
          "cut-short": { [SET]: { body: '{"data":[]', cutShort: true } },
          page: { [SET]: { body: "<html>" } },
          list: { [SET]: { body: '{"data":[{}]}' } },
          empty: { [SET]: { body: "{}" } },
          marked: { [SET]: { body: "\ufeff" + page([card("c1")]).body } },
          nameless: { [SET]: page([card("c1"), card("c2", { name: null, set_name: null }), card("c3")]) },
          "second-page": { [SET]: page([card("c1")], next), [next]: { status: 500 } },
        };
        for (const [what, world] of Object.entries(wrong)) {
          provider.says(world);
          await both("c-" + what, await imported());
          await gone();
        }
        // A review said no to one card of a set that changed. It stops there, and those before it stay.
        provider.says({ [SET]: page(cards(3)) });
        await imported();
        await ts();
        await onCard("c2", no);
        provider.says({ [SET]: page(cards(3).map((one) => ({ ...one, set_name: "Another" }))) });
        await both("c-rejected", await imported());
        await gone();
        console.info("c: what the provider refuses");

        // What a job says that cannot be worked on, and what its worker is told not to do.
        provider.says({ [SET]: page(cards(1)) });
        const pinned = async (change: JsonObject) => {
          const job = await imported();
          await inc.query(
            `UPDATE ${JOBS} SET payload=jsonb_set(payload,'{profileSnapshot}',(payload->'profileSnapshot')||$2::text::jsonb) WHERE job_id=$1`,
            [job, JSON.stringify(change)],
          );
          return job;
        };
        const scoped = (scope: JsonObject, more: JsonObject = {}) =>
          imported(undefined, { payload: { scope, ...more } });
        const unpinned = { profileSnapshot: null };
        const unreadable: Readonly<Record<string, () => Promise<string>>> = {
          "unknown-version": () => pinned({ profileVersion: "none" }),
          "another-unit": () => pinned({ ingestionUnitKey: PICTURES }),
          unpinned: () => imported(undefined, { payload: unpinned }),
          several: () => scoped({ provider: "Scryfall", setId: "tsp" }, unpinned),
          "no-provider": () => scoped({ provider: "none", setId: "tsp" }, unpinned),
          setless: () => scoped({ provider: "scryfall" }),
          retired: () => scoped({ provider: " TCGplayer ", setId: "tsp" }),
          exhausted: () => imported(undefined, { row: "attempt_count=10" }),
        };
        // A job that does not say who asked fails at once. The incumbent takes it up until its tenth attempt.
        const contextless = await imported(undefined, { row: "event_context=NULL" });
        await copy();
        const refusal = await ts().catch((error: Error) => error.message);
        note("d-contextless", await worked(), await state(native, contextless), refusal, await state(inc, contextless));
        await gone();
        for (const [what, make] of Object.entries(unreadable)) {
          await both("d-" + what, await make());
          await gone();
        }
        for (const [what, settings] of Object.entries<Readonly<Record<string, string>>>({
          "imports-off": { CATALOG_INTEGRATION_IMPORTS_DISABLED: "scryfall" },
          "unit-off": { CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: UNIT },
          "provider-off": { CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "scryfall" },
          "emergency-stop": { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "all" },
          "emergency-unit": { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS: UNIT },
        })) {
          await both("d-" + what, await imported(), settings);
          await gone();
        }
        const settings = { CATALOG_INTEGRATION_WORKER_MODE: "disabled" };
        const left = await imported();
        await copy();
        const idle = under(settings, () => servicesOf(inc));
        note(
          "d-worker-off",
          await probe({ settings }),
          await ts(inc, otherControl, { by: idle }),
          await state(native, left),
        );
        await parity();
        await gone();
        note("d-unknown-setting", await probe({ settings: { CATALOG_INTEGRATION_WORKER_MODE: "other" } }));
        console.info("d: jobs that cannot be worked on");

        // What the scope of a sync run is told, by its unit or by the job it named before.
        const worlds = { settled: { [SET]: page(cards(3)) }, partial: { [SET]: { status: 500 } } };
        for (const [what, world] of Object.entries(worlds)) {
          await asRun();
          provider.says(world);
          await both("e-" + what, await imported(undefined, { run: RUN }));
          // Asked for once more by the same run, it is only given what changed.
          await project();
          await both("e-" + what + "-again", await imported(undefined, { run: RUN }));
          const changed = cards(3).map((one) => (one.id === "c2" ? { ...one, artist: "Another" } : one));
          if (what === "settled") provider.says({ [SET]: page(changed) });
          await both("e-" + what + "-changed", await imported(undefined, { run: RUN }));
          note("e-" + what + "-scope", await scope(native));
          /** The scope names this job as its last one. */
          const linked = async (how: string, job: string) => {
            await inc.query("UPDATE catalog_scope_sync_state SET last_job_id=$1", [job]);
            await both(`e-${what}-${how}`, job);
            note(`e-${what}-${how}-scope`, await scope(native));
          };
          await linked("exhausted", await imported(undefined, { run: RUN, row: "attempt_count=10" }));
          const retired = { scope: { provider: "tcgplayer", setId: "tsp" } };
          await linked("retired", await imported(undefined, { run: RUN, payload: retired }));
          await gone();
        }
        // A run that is not there, or has no such unit, is told nothing.
        provider.says({ [SET]: page(cards(1)) });
        await both("e-no-run", await imported(undefined, { run: "run_unknown" }));
        await asRun();
        await inc.query(`UPDATE ${JOBS} SET payload=jsonb_set(payload,'{selectedUnits}','[]') WHERE job_id=$1`, [RUN]);
        await both("e-no-unit", await imported(undefined, { run: RUN }));
        await gone();
        console.info("e: scopes of sync runs");

        // Each set is taken once per job. What was said of another set stays, its latest outcome alone.
        const outcome = (expansionId: string, status: string, count: number) => ({
          ...{ providerKey: "scryfall", languageCode: "en", expansionId, status, observed: count, reapplied: 0 },
          ...{ reason: status === "failed" ? "No." : null, providerUsageEvidence: null },
        });
        const holding = (...outcomes: JsonObject[]) => {
          const counts = { requested: 9, imported: 0, observed: 0, reapplied: 0, skipped: 0, failed: 0 };
          return `attempt_count=9,result='${JSON.stringify({ ...counts, outcomes })}'`;
        };
        const other = [outcome("set:lea", "failed", 0), outcome("set:lea", "imported", 4)];
        await both("f-beside", await imported(undefined, { row: holding(...other) }));
        await gone();
        const ended = [...other, outcome("set:tsp", "failed", 0)];
        await both("f-done", await imported(undefined, { row: holding(...ended) }));
        await gone();
        console.info("f: sets of one job");

        // Another worker's claim is left alone for as long as it lasts.
        const taken = await imported(undefined, {
          row: "status='running',started_at=created_at,attempt_count=1,claim_owner_id='other-worker',claimed_until=now()+interval '1 hour'",
        });
        await both("g-claimed", taken);
        await lapse();
        note("g-lapsed", await worked(), await ts(), await state(native, taken));
        await parity();
        await gone();
        console.info("g: claims of another worker");

        // A worker told to stop gives the job back with its attempt. One that dies keeps both, and
        // the next goes on with the cards that are missing. No card is recorded twice.
        const many = page(cards(60));
        const atCard = (id: string, what: string) => `IF NEW.stream_id LIKE '%\\_${id}' THEN ${what}; END IF`;
        const interrupted = async (
          tag: string,
          run: string | undefined,
          interrupt: (pass: Pass) => Promise<string>,
        ) => {
          provider.says({ [SET]: many });
          const job = await imported(undefined, run ? { run } : {});
          await copy();
          await hinder(atCard("c30", "PERFORM pg_sleep(4)"), [native]);
          const pass = start();
          await until("a card under way", asleep);
          const receipt = await interrupt(pass);
          await until("the end of its session", async () => !(await working()));
          await unhinder([native]);
          note(tag, receipt, await state(native, job), await facts(native));
          await control.query("DELETE FROM platform_control_leases");
          await lapse([native]);
          note(tag + "-finished", await worked(), await ts(), await state(native, job), await outcomes(native, job));
          note(tag + "-facts", await facts(native), await facts(inc));
          await parity(false);
          await gone();
        };
        for (const [tag, run] of [
          ["h", undefined],
          ["h-run", "run_unknown"],
        ] as const) {
          await interrupted(tag + "-stopped", run, async (pass) => {
            pass.stop();
            return pass.receipt();
          });
          await interrupted(tag + "-crashed", run, async (pass) => {
            await pass.crash();
            return "crashed";
          });
          await interrupted(tag + "-deposed", run, async (pass) => {
            await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
            await control.query(
              "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
            );
            return pass.receipt();
          });
        }
        // It stops while the provider is asked, too.
        provider.says({ [SET]: { ...many, held: () => wait(3_000) } });
        provider.heard();
        const halted = await imported();
        await copy();
        const halting = start();
        await until("a request", async () => provider.heard().length > 0);
        halting.stop();
        note("h-stopped-asking", await halting.receipt(), await state(native, halted), await facts(native));
        await gone();
        console.info("h: a worker that stops, dies or loses its lease");

        // Another worker takes the claim while a set is read. Nothing more is written for it.
        const rob = `UPDATE ${JOBS} SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour'`;
        provider.says({ [SET]: { ...page(cards(3)), held: () => native.query(rob) } });
        const robbed = await imported();
        await copy();
        note("i-robbed", await probe(), await state(native, robbed), await facts(native));
        await gone();
        console.info("i: a claim taken over");

        // What the database does not take is tried three times in a pass and again in the next. On
        // the fifth attempt the set fails, and what was recorded stays.
        provider.says({ [SET]: page(cards(30)) });
        for (const [tag, code] of [
          ["j-passing", "55P03"],
          ["j-refused", "P0001"],
        ] as const) {
          const job = await imported(undefined, { row: "attempt_count=3" });
          await copy();
          await hinder(atCard("c30", `RAISE EXCEPTION 'no' USING ERRCODE='${code}'`), [native, inc]);
          note(tag, await worked(), await state(native, job), await facts(native));
          await lapse([native]);
          note(tag + "-last", await worked(), await state(native, job), await outcomes(native, job));
          note(tag + "-incumbent", await ts(), await state(inc, job), await outcomes(inc, job), await facts(inc));
          await unhinder([native, inc]);
          await gone();
        }
        const mended = await imported();
        await copy();
        await hinder(atCard("c30", "RAISE EXCEPTION 'no' USING ERRCODE='55P03'"), [native]);
        note("j-mended", await worked(), await state(native, mended), await facts(native));
        await unhinder([native]);
        await lapse([native]);
        note("j-mended-again", await worked(), await state(native, mended), await facts(native), await ts());
        await parity(false);
        await gone();
        console.info("j: what the database refuses");

        // Those who wait for a job, and the projections of what it changed, hear of each step from either.
        const wakes: { channel: string; payload: string }[] = [];
        listener.on("notification", ({ channel, payload }) => {
          const { emittedAt: _, ...said } = JSON.parse(payload ?? "null") as Record<string, unknown>;
          wakes.push({ channel, payload: JSON.stringify(said) });
        });
        for (const channel of channels) await listener.query("LISTEN " + channel);
        /** What was heard, once a notification of its own came after it. */
        const heard = async () => {
          await pools.admin.query("SELECT pg_notify($1,'{\"drained\":true}')", [channels[0]]);
          const isOwn = (wake: { payload: string }) => wake.payload === '{"drained":true}';
          await until("its own notification", async () => wakes.some(isOwn));
          const come = wakes.splice(0).filter((wake) => !isOwn(wake));
          return channels.map((channel) => come.filter((wake) => wake.channel === channel).map((wake) => wake.payload));
        };
        provider.says({ [SET]: page(cards(3)) });
        const waited = await imported();
        await copy();
        await heard();
        note("k-woke", await worked());
        const woken = await heard();
        note("k-incumbent", await ts(), await state(native, waited));
        expect(woken).toEqual(await heard());
        note("k-wakes", ...woken.map((payloads) => String(payloads.length)));
        await parity();
        await gone();
        console.info("k: wakes");

        // Two lanes at once: one has it at a time. Either goes on where the other left the job.
        provider.says({ [SET]: many });
        await imported();
        await copy();
        await hinder(atCard("c30", "PERFORM pg_sleep(2)"), [native]);
        const turn = start();
        await until("its turn", asleep);
        const another = "another-worker";
        note("l-meanwhile", await probe({ owner: another }), await ts(native, control, { worker: another }));
        note("l-turn", await turn.receipt(), await ts());
        await unhinder([native]);
        await parity();
        await gone();
        const handed = await imported(undefined, { run: "run_unknown" });
        await copy();
        await hinder(atCard("c30", "PERFORM pg_sleep(2)"), [native]);
        const stop = new AbortController();
        const partial = ts(native, control, { signal: stop.signal });
        await until("a card under way", asleep);
        stop.abort();
        note("l-incumbent-stopped", await partial.catch(() => "stopped"), await facts(native));
        await unhinder([native]);
        await control.query("DELETE FROM platform_control_leases");
        await lapse([native]);
        note("l-handed-over", await worked(), await state(native, handed), await facts(native), await ts());
        await parity(false);
        await gone();
        console.info("l: two lanes and a handover");

        // Only the native lane has an end to how much it reads, how long it reads and whom it asks.
        const ends: Readonly<Record<string, World>> = {
          elsewhere: { [SET]: page(cards(1), "https://cards.fixture.invalid/2") },
          "led-away": {
            [SET]: { status: 302, to: "https://cards.fixture.invalid/set" },
            "https://cards.fixture.invalid/set": page(cards(1)),
          },
          "led-on": { [SET]: { status: 302, to: SET + "&again=true" }, [SET + "&again=true"]: page(cards(1)) },
          endless: { [SET]: { body: " ".repeat((64 << 20) + 1) } },
          late: { [SET]: { ...page(cards(1)), held: () => wait(42_000) } },
        };
        for (const [tag, world] of Object.entries(ends)) {
          provider.says(world);
          const job = await imported();
          await copy();
          note("m-" + tag, await worked(), await state(native, job), await outcomes(native, job), await facts(native));
          await gone();
        }
        console.info("m: ends of a set");

        // The rest is of the Merge Candidates of an import that belongs to a sync run.
        const MTGJSON = "mtgjson:mtg:single-card:reference-data";
        const bySet = { provider_key: "mtgjson", unit_key: MTGJSON, set_id: null };
        /** Records what another provider says of a card, in a run of its own. */
        const noted = async (id: string, facts: JsonObject, given: JsonObject = {}) => {
          const number = numberOf(id);
          const normalized = {
            ...{ kind: "magic-card-print", languageCode: "en", tcg: "magic", name: "Card c" + number },
            ...{ setCode: "tsp", setName: "Time Spiral", cardNumber: number, rarity: "rare" },
            mergeIdentity: { collectorNumber: number, languageCode: "en", productForm: "magic-card-print" },
            ...{ cardVariantKey: "standard", externalCatalogItemReferences: [], ...facts },
          };
          const command: JsonObject = {
            ...{ type: "RecordSourceObservation", observationId: id, syncRunId: "run_prior" },
            ...{ providerKey: "mtgjson", externalKey: "card:" + id, languageCode: "en" },
            ...{ sourceUrl: "https://cards.fixture.invalid/" + id, sourceRecordHash: "hash-" + id },
            ...{ observedAt: "2026-10-01T00:00:00.000Z", sourceProfileKey: "mtg-card-reference-data" },
            ...{ sourceProfileVersion: "2026.06.19", sourceMappingFingerprint: "sha256:mapping" },
            ...{ normalized, sourcePayload: { id }, ...given },
          };
          const streamId = sourceObservationStreamId(id);
          await observing.commandHandler({
            ...{ streamId, context: others, command: command as unknown as SourceObservationCommand },
          });
        };
        /** Makes the candidates of what other providers said. */
        const gathered = async () => {
          await project();
          await gatherMergeCandidates(inc, others, { syncRunId: "run_prior" });
          await project();
        };
        /** The candidate that has an observation. */
        const holder = async (observation: string) => {
          const id = observation.startsWith("c") ? "scryfall_card_en_" + observation : observation;
          const found = await all(
            inc,
            `SELECT payload->>'candidateId' AS id FROM event_store_events WHERE ${matched}
              AND payload->'snapshot'->'membership' @> $1::text::jsonb ORDER BY global_position DESC LIMIT 1`,
            [JSON.stringify([{ observationId: id }])],
          );
          return String(found[0]!.id);
        };
        const actor = { userId: "usr_reviewer", accountId: "acc_catalog" };
        const then = "2026-10-09T00:00:00.000Z";
        const reviewed = {
          promote: { type: "PromoteCatalogMergeCandidate", reason: "Right.", actor, promotedAt: then },
          ignore: { type: "IgnoreCatalogMergeCandidate", reason: "Not a card.", actor, ignoredAt: then },
          defer: { type: "DeferCatalogMergeCandidate", reason: "Later.", actor, deferredAt: then },
        };
        const review = async (how: keyof typeof reviewed, ...of: string[]) => {
          for (const one of of) await onCandidate(await holder(one), reviewed[how]);
        };
        const lastSnapshot = async (id: string) =>
          (
            await all(
              inc,
              "SELECT payload->'snapshot' AS held FROM event_store_events WHERE stream_id=$1 AND payload?'snapshot' ORDER BY stream_version DESC LIMIT 1",
              [catalogMergeCandidateStreamId(id)],
            )
          )[0]!.held as JsonObject;
        /** Imports these cards in both, for a sync run, and says what it decided. The read models show what is there. */
        const gather = async (tag: string, of: readonly unknown[], run = "run_unknown", isShown = true) => {
          if (isShown) await project();
          provider.says({ [SET]: page(of) });
          const job = await imported(undefined, { run });
          const [now] = await all(inc, "SELECT clock_timestamp()::text AS at");
          await both(tag, job);
          note(tag + "-decided", await choices(native, String(now!.at)));
        };
        const numbered = (id: string, collectorNumber: string, given: JsonObject = {}) =>
          card(id, { collector_number: collectorNumber, ...given });

        // What a set comes to, and what is written once more.
        const first = [
          ...cards(4),
          card("c5", { finishes: ["etched", "foil", "nonfoil"] }),
          // One id of a provider's for two cards.
          ...[card("c6", { tcgplayer_id: 1007 }), card("c7")],
          // Two records of one card.
          ...[numbered("c8", "8"), numbered("c9", "8", { tcgplayer_id: 1008, rarity: "common", artist: "Another" })],
          card("c10", { lang: "ja", printed_name: "\u6642" }),
          card("c11", { rarity: null, artist: null, image_uris: null, tcgplayer_id: null, released_at: null }),
          card("c12", { name: " Zoe\u0308 \u00a0" }),
        ];
        await placed("scope_tsp");
        await gather("n-created", first);
        await gather("n-again", first);
        await gather("n-another-run", first, "run_another");
        await gather("n-projected", first, "run_another");
        const second = first.map((one, i) => (i % 2 ? one : { ...one, set_name: "Time Spiral!" }));
        await gather("n-changed", second, "run_another");
        await gone();
        await placed("scope_tsp", { set_id: null, set_name: "Tsp " });
        await placed("scope_other", { set_id: "tsp", review_status: "proposed" });
        await gather("n-by-code", cards(60));
        await gone();
        await gather("n-unplaced", cards(2));
        await placed("scope_tsp");
        await placed("scope_other", { set_id: null, set_name: "time spiral", language_coordinates: {} });
        await gather("n-placed-twice", [...cards(2), card("c10", { lang: "ja" })]);
        await gone();
        await placed("scope_tsp", { set_name: "Another", series_id: "s" });
        await gather("n-placed-elsewhere", cards(2));
        await gone();
        // A series places no card, also none that an earlier import recorded.
        const ofSeries = { ...bySet, set_name: null, series_id: "s" };
        for (const tag of ["n-set-and-series", "n-series-alone"]) {
          await placed("scope_tsp");
          await placed("scope_series", ofSeries);
          if (tag === "n-set-and-series") await placed("scope_tsp", bySet);
          await noted("m1", { seriesId: "s" });
          await gathered();
          await gather(tag, cards(2));
          await gone();
        }
        console.info("n: candidates of a set");

        // What two providers say of one card, whether or not the projection has seen it.
        const itemOf = (id: string) => [{ providerKey: "TCGplayer", externalKey: `product:${id}` }];
        for (const seen of [true, false]) {
          await placed("scope_tsp");
          await placed("scope_tsp", bySet);
          await noted("m1", { externalCatalogItemReferences: itemOf("1001") });
          await noted("m2", {
            ...{ name: "Card two", rarity: "common", releaseDate: "2006-10-01", releaseYear: 2006 },
            ...{ imageUrls: ["https://cards.fixture.invalid/other.jpg"], productLineName: "Magic" },
            externalProductReferences: [
              {
                providerKey: "tcgplayer",
                externalKey: "Sku:2",
                selectedOptions: [{ dimensionId: "d", optionId: "o" }],
              },
              { providerKey: "tcgplayer", externalKey: "sku:2", selectedOptions: [] },
            ],
          });
          await noted("m3", { externalCatalogItemReferences: itemOf("1033"), barcode: " 123 " });
          await noted("m33", { externalCatalogItemReferences: itemOf("1003"), releaseDate: "2006-10-01" });
          for (const id of ["m4", "m44", "m5"]) await noted(id, { cardNumber: "4", mergeIdentity: null });
          await noted("m6", { mergeIdentity: { languageCode: " EN ", collectorNumber: "6" }, cardVariantKey: null });
          const plan = {
            promotionProfileKey: "mtg",
            promotionProfileVersion: "1",
            promotionPlanFingerprint: "sha256:plan",
          };
          for (const [id, item] of [
            ["m1", "itm_1"],
            ["m4", "itm_4"],
            ["m44", "itm_44"],
          ] as const)
            await observing.commandHandler({
              streamId: sourceObservationStreamId(id),
              command: { type: "PromoteSourceObservation", catalogItemId: item, promotedAt: then, ...plan },
              context: others,
            });
          await gathered();
          if (!seen) await plainly("DELETE FROM catalog_source_observations");
          const tag = seen ? "o-joined" : "o-unseen";
          await gather(tag, cards(7));
          await gather(tag + "-again", cards(7), "run_another");
          await gone();
        }
        console.info("o: two providers");

        // Cards that turn out to be others, with candidates that nobody reviewed.
        await placed("scope_tsp");
        await gather("p-first", cards(4));
        await gather("p-renumbered", [numbered("c1", "101"), ...cards(4).slice(1)]);
        await gather("p-joined", [numbered("c1", "101"), numbered("c2", "3"), ...cards(4).slice(2)]);
        await gather("p-parted", [numbered("c1", "101"), ...cards(4).slice(1)]);
        await gather("p-back", cards(4));
        await gather("p-moved-on", [numbered("c1", "101"), ...cards(4).slice(1)]);
        await gather("p-taken", [numbered("c1", "101"), numbered("c9", "1")]);
        await gather("p-traded", [numbered("c1", "101"), numbered("c2", "3"), numbered("c3", "2")]);
        await gone();
        await placed("scope_tsp");
        await gather("p-one", [numbered("c5", "5"), numbered("c6", "5"), numbered("c7", "7")]);
        await gather("p-handed", [numbered("c5", "5"), numbered("c6", "7"), numbered("c7", "8")]);
        await gather("p-handed-again", [numbered("c5", "5"), numbered("c6", "7"), numbered("c7", "8")]);
        await gone();
        console.info("p: cards with another identity");

        // Candidates that were reviewed keep their decision. What they lack is linked to their Items.
        const item = async (id: string, ...events: ItemEvent[]) => {
          const created = {
            itemId: id,
            languageCode: "en",
            title: { en: id },
            subtitle: null,
            description: { en: "" },
          };
          await createPostgresEventStore({ pool: inc }).appendToStream({
            streamId: "catalog.item-" + id,
            expectedVersion: "no_stream",
            context: others,
            events: [{ eventType: "catalog.catalog-item.created", payload: created }, ...events],
          });
        };
        const linked = (externalKey: string) => ({
          eventType: "catalog.catalog-item.external-catalog-item-reference-linked",
          payload: { providerKey: "tcgplayer", externalKey },
        });
        const appliedTo = async (of: string, catalogItemId: string, finishField?: string) => {
          const id = await holder(of);
          const { streamId, versions } = { streamId: catalogMergeCandidateStreamId(id), versions: await heads(inc) };
          const version = Number(versions.find((head) => head.stream_id === streamId)!.current_version);
          const application = {
            ...{ approvalVersion: version, catalogItemId, appliedMode: "create", planFingerprint: "sha256:plan" },
            ...{ jobId: "job_1", unitId: "unit_1" },
          };
          const payload = { candidateId: id, ...application, appliedAt: then };
          const fields = [{ fieldPath: "catalogItem.cardVariant", fieldId: finishField ?? "" }];
          const plan = { ...application, mode: "create", catalogMapping: { fields } };
          const planned = { candidateId: id, plan, plannedAt: then };
          await createPostgresEventStore({ pool: inc }).appendToStream({
            ...{ streamId, expectedVersion: version, context: others },
            events: [
              ...(finishField ? [{ eventType: "catalog.merge-candidate.promotion-planned", payload: planned }] : []),
              { eventType: "catalog.merge-candidate.promotion-applied", payload },
            ],
          });
        };
        const bare = (count: number) => cards(count).map((one) => ({ ...one, tcgplayer_id: null }));
        await placed("scope_tsp");
        await gather("q-first", bare(8));
        await review("promote", "c1", "c2", "c4", "c5", "c6");
        await review("ignore", "c3");
        await review("defer", "c7");
        await item("itm_2");
        await item("itm_4", { eventType: "catalog.catalog-item.archived", payload: { itemId: "itm_4" } });
        await item("itm_5", linked("product:1005"));
        for (const [of, id] of [
          ["c2", "itm_2"],
          ["c6", "itm_2"],
          ["c4", "itm_4"],
          ["c5", "itm_5"],
        ] as const)
          await appliedTo(of, id);
        await gather("q-unchanged", bare(8));
        await gather(
          "q-renamed",
          bare(2).map((one) => ({ ...one, artist: "Another" })),
        );
        await gather("q-linked", cards(8));
        await gather("q-linked-again", cards(8), "run_another");
        await gather("q-without", bare(8));
        await gather("q-one-linked", [card("c2", { tcgplayer_id: 77 })]);
        await gather("q-pending", [card("c1", { tcgplayer_id: 78 }), card("c3")]);
        await gather("q-refused", [card("c4", { tcgplayer_id: 79 })]);
        // A review of a record that has gained its number since keeps its candidate.
        await gone();
        for (const [tag, more] of Object.entries({ "q-grown": {}, "q-grown-other": { name: "Another" } })) {
          await placed("scope_tsp");
          await placed("scope_tsp", bySet);
          await noted("m70", { cardNumber: null, mergeIdentity: null });
          await gathered();
          await review("defer", "m70");
          await noted("m70", { cardNumber: "70", mergeIdentity: null, ...more });
          await gather(tag, cards(1));
          await gather(tag + "-again", cards(1));
          await gone();
        }
        console.info("q: reviewed candidates");

        // What an import refuses, because a reviewer has to say what becomes of a candidate.
        const refusals: Readonly<Record<string, () => Promise<readonly JsonObject[]>>> = {
          rekeyed: async () => {
            await review("defer", "c1");
            return [numbered("c1", "101")];
          },
          "promoted-rekeyed": async () => {
            await review("promote", "c1");
            return [numbered("c1", "101"), numbered("c2", "102")];
          },
          "into-promoted": async () => {
            await review("promote", "c2");
            return [numbered("c1", "2")];
          },
          "into-deferred": async () => {
            await review("defer", "c2");
            return [numbered("c1", "2")];
          },
          "into-emptied": async () => {
            // An import emptied the candidate. A reviewer had a word about it since.
            const id = await holder("c2");
            await gather("r-emptied", [numbered("c2", "3"), card("c3")]);
            await onCandidate(id, {
              type: "MarkCatalogMergeCandidateStale",
              reason: " Not it. ",
              staleAt: then,
              triggeredByObservationIds: [],
            });
            return [numbered("c2", "3"), numbered("c3", "2")];
          },
          "parted-reviewed": async () => {
            await gather("r-together", [numbered("c1", "1"), numbered("c5", "1")]);
            await review("defer", "c5");
            return [numbered("c1", "1"), numbered("c5", "5")];
          },
          "less-than-promoted": async () => {
            await gather("r-both", [numbered("c1", "1"), numbered("c5", "1", { name: "Card c1" })]);
            await review("promote", "c5");
            return [card("c1")];
          },
          "no-longer-placed": async () => {
            await placed("scope_tsp", bySet);
            await noted("m80", {});
            await gathered();
            await inc.query(
              "UPDATE catalog_provider_scope_mappings SET review_status='revoked' WHERE provider_key='mtgjson'",
            );
            return cards(1);
          },
          "placed-elsewhere": async () => {
            await placed("scope_tsp", bySet);
            await noted("m80", {});
            await gathered();
            await inc.query(
              "UPDATE catalog_provider_scope_mappings SET scope_record_id='scope_other' WHERE provider_key='mtgjson'",
            );
            return cards(1);
          },
          unproven: async () => {
            const held = await lastSnapshot(await holder("c1"));
            const [member] = held.membership as JsonObject[];
            await onCandidate(await holder("c1"), {
              type: "AddObservationToCatalogMergeCandidate",
              member: { ...member, observationId: "gone" },
              updatedAt: then,
            });
            return cards(1);
          },
          "two-of-one": async () => {
            const snapshot = {
              ...(await lastSnapshot(await holder("c1"))),
              identityFingerprint: "sha256:" + "a".repeat(64),
            };
            for (const candidateId of ["cand_x", "cand_y"])
              await onCandidate(candidateId, {
                type: "CreateCatalogMergeCandidate",
                candidateId,
                snapshot,
                createdAt: then,
              });
            return cards(1);
          },
          "one-in-two": async () => {
            const snapshot = await lastSnapshot(await holder("c1"));
            await onCandidate("cand_x", {
              type: "CreateCatalogMergeCandidate",
              candidateId: "cand_x",
              snapshot,
              createdAt: then,
            });
            return cards(1);
          },
          "held-elsewhere": async () => {
            const snapshot = { ...(await lastSnapshot(await holder("c1"))), identityFingerprint: "sha256:own" };
            await onCandidate("cand_x", {
              type: "CreateCatalogMergeCandidate",
              candidateId: "cand_x",
              snapshot,
              createdAt: then,
            });
            await onCandidate("cand_x", reviewed.promote);
            return cards(1);
          },
          "legacy-run": () => Promise.resolve(cards(1)),
        };
        for (const [what, prepare] of Object.entries(refusals)) {
          await placed("scope_tsp");
          provider.says({ [SET]: page(cards(3)) });
          await imported(undefined, { run: "run_unknown" });
          await ts();
          await project();
          const of = await prepare();
          await gather("r-" + what, of, what === "legacy-run" ? "Legacy" : "run_unknown");
          await gone();
        }
        // A member that a review said no to leaves its candidate.
        await placed("scope_tsp");
        await gather("r-members", [numbered("c1", "1"), numbered("c2", "1"), card("c3")]);
        await project();
        for (const id of ["c2", "c3"]) await onCard(id, no);
        await gather("r-rejected", [numbered("c1", "1"), card("c4")], undefined, false);
        await gather("r-rejected-seen", [numbered("c1", "1"), card("c4")]);
        await gone();
        console.info("r: what an import refuses");

        // Sealed products are known by their name, and TCGplayer's sets by the name it lists them by.
        const sealedUnit = "tcgplayer:mtg:sealed-product:source-observation-import";
        const listed = { provider_key: "tcgplayer", unit_key: sealedUnit, product_line_id: "1", set_id: null };
        const [profile] = await all(
          inc,
          `SELECT profile_key AS "sourceProfileKey",profile_version AS "sourceProfileVersion" FROM catalog_provider_integration_profile_versions
            WHERE provider_key='tcgplayer' AND ingestion_unit_key=$1 AND active`,
          [sealedUnit],
        );
        const box = (id: string, productName: string, facts: JsonObject = {}) =>
          noted(
            id,
            {
              ...{ kind: "magic-sealed-product", name: productName, cardNumber: null, cardVariantKey: null },
              ...{ mergeIdentity: null, setCode: null, setName: null, setId: "77", productLineId: "1" },
              ...{ sealedProductForm: "booster-box", ...facts },
            },
            { providerKey: "tcgplayer", ...profile },
          );
        const observedSet = (setNameId: string, label: string) =>
          inc.query(
            `INSERT INTO catalog_provider_scope_observations (provider_key,unit_key,scope_kind,source_query_kind,language_code,external_id,label,parents,metadata,observation_hash,scan_id,scanned_at)
              VALUES ('tcgplayer',$1,'set','set-names','en',$2,$2,'["1"]',$3::text::jsonb,'hash','scan',now())`,
            [
              sealedUnit,
              label,
              JSON.stringify({ productLineId: "1", active: "true", grantId: "g", cleanSetName: label, setNameId }),
            ],
          );
        await placed("scope_tsp");
        await placed("scope_tsp", { ...listed, set_name: "Time Spiral Listed" });
        await observedSet("77", "Time Spiral Listed");
        await observedSet("78", "Another");
        await box("s1", "Booster Box");
        await box("s2", "Booster Pack", { barcode: "0123" });
        await box("s3", "Bundle", { setId: "78" });
        await box("s4", "Case", { setId: null, boxOfSetEvidence: ["77"] });
        await box("s5", "Case of two", { setId: null, boxOfSetEvidence: ["77", "78"] });
        await gathered();
        await gather("s-sealed", cards(1));
        await inc.query('UPDATE catalog_provider_scope_observations SET metadata=metadata||\'{"active":"false"}\'');
        await gather("s-unlisted", cards(1));
        await gone();
        // One recorded before its name was part of its identity goes on as it was.
        for (const [tag, boxes] of Object.entries({
          "s-unnamed": ["Booster Box"],
          "s-unnamed-two": ["Booster Box", "Booster Pack"],
        })) {
          await placed("scope_tsp");
          await placed("scope_tsp", { ...listed, set_id: "77" });
          for (const [i, productName] of boxes.entries())
            await box("s" + (i + 1), productName, { sealedProductForm: null, productForm: "booster-box" });
          await gathered();
          for (const [i, productName] of boxes.entries()) await box("s" + (i + 1), productName);
          await gather(tag, cards(1));
          await gather(tag + "-again", cards(1), "run_another");
          await gone();
        }
        console.info("s: sealed products");

        // The candidates of a set in several commits, with a worker that stops, dies or is robbed.
        const of = "stream_id LIKE 'catalog.merge-candidate-%'";
        const during = (which: string) => `IF NEW.${of} AND ${which} THEN PERFORM pg_sleep(4); END IF`;
        const theFirst = during(`NOT EXISTS (SELECT FROM event_store_events WHERE ${of})`);
        const theLast = during(`(SELECT count(*) FROM event_store_events WHERE ${of})=59`);
        const parted = async (
          tag: string,
          when: string,
          interrupt: (pass: Pass) => Promise<string>,
          [now, before]: World[string][] = [many],
        ) => {
          await placed("scope_tsp");
          if (before) {
            provider.says({ [SET]: before });
            await imported(undefined, { run: "run_before" });
            await ts();
          }
          provider.says({ [SET]: now! });
          const job = await imported(undefined, { run: "run_unknown" });
          await copy();
          await hinder(when, [native]);
          const pass = start();
          await until("a candidate under way", asleep);
          const receipt = await interrupt(pass);
          await until("the end of its session", async () => !(await working()));
          await unhinder([native]);
          const written = async (db: PgQueryable) =>
            line(
              db,
              `SELECT split_part(event_type,'.',3)||' '||count(*) AS line FROM event_store_events WHERE ${matched} GROUP BY split_part(event_type,'.',3) ORDER BY 1`,
            );
          note(tag, receipt, await state(native, job), await written(native));
          await control.query("DELETE FROM platform_control_leases");
          await lapse([native]);
          note(tag + "-finished", await worked(), await ts(), await state(native, job), await written(native));
          await parity(false);
          await gone();
        };
        await parted("t-stopped", theFirst, async (pass) => {
          pass.stop();
          return pass.receipt();
        });
        await parted("t-crashed", theLast, async (pass) => {
          await pass.crash();
          return "crashed";
        });
        await parted("t-robbed", theFirst, async (pass) => {
          // It waits for the batch, which holds the job's row.
          await native.query(rob);
          return pass.receipt();
        });
        // Two pairs of cards have each other's numbers now. Each pair is one commit.
        const pairs = (...numbers: number[]) =>
          page(numbers.map((number, i) => numbered("c" + (i + 1), String(number))));
        const exchanged = [pairs(2, 1, 4, 3), pairs(1, 2, 3, 4)];
        const after = (count: number) => during(`(SELECT count(*) FROM event_store_events WHERE ${of})=${count}`);
        await parted(
          "t-exchange-stopped",
          after(4),
          async (pass) => {
            pass.stop();
            return pass.receipt();
          },
          exchanged,
        );
        await parted(
          "t-exchange-crashed",
          after(6),
          async (pass) => {
            await pass.crash();
            return "crashed";
          },
          exchanged,
        );
        // An approval meanwhile: the native lane reads the candidates again, and leaves the approved one alone.
        await placed("scope_tsp");
        provider.says({ [SET]: many });
        await imported(undefined, { run: "run_unknown" });
        await ts();
        // The candidates go by their ids: the review reaches the last one while the first commit is under way.
        const candidates = (
          await all(
            inc,
            `SELECT DISTINCT payload->>'candidateId' AS id FROM event_store_events WHERE ${matched} ORDER BY 1`,
          )
        ).map((row) => String(row.id));
        const [leading, decided] = [candidates[0]!, candidates.at(-1)!];
        const again = await imported(undefined, { run: "run_another" });
        await copy();
        const atFirst = `IF NEW.stream_id='${catalogMergeCandidateStreamId(leading)}' THEN PERFORM pg_sleep(4); END IF`;
        await hinder(atFirst, [native]);
        const reviewing = start();
        await until("a candidate under way", asleep);
        const audit = { action: "promote", actor, reason: "Right.", decidedAt: then };
        const approval = { candidateId: decided, audit, promotedAt: then };
        const type = "catalog.merge-candidate.promoted";
        await native.query(
          ...moving(catalogMergeCandidateStreamId(decided), type, approval, "evt_00000000000000000000000001"),
        );
        note("t-reviewed", await reviewing.receipt(), await state(native, again), await outcomes(native, again));
        await unhinder([native]);
        note(
          "t-reviewed-last",
          await line(
            native,
            "SELECT string_agg(split_part(event_type,'.',3),' ' ORDER BY stream_version) AS line FROM event_store_events WHERE stream_id=$1",
            [catalogMergeCandidateStreamId(decided)],
          ),
        );
        await gone();
        console.info("t: candidates in several commits");

        const bench = {
          ...{ native, inc, control, provider, imported, both, note, copy, gone, project, parity, lapse, placed },
          ...{ start, worked: () => worked(), ts: () => ts(), state, outcomes, facts },
          ...{ review, item, linked, appliedTo, holder, choices },
        };
        await setsInOneFile(bench);
        await setsOfYugioh(bench);
        await setsOfLorcana(bench);
        await setsOfScrydex(bench);
        // TCGdex, whose sets are read card by card.
        await setsOfTcgdex(bench);

        expect(await schedules(control)).toEqual([{ runner_name: lane, interval_ms: 1, on_interval: true }]);
        expect(await schedules(otherControl)).toEqual([]);
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      listener.release();
      await provider.close();
      await closeMultiContextTestPools(pools);
    }
  },
  1_200_000,
);

// What the native pass took, worked through, changed and could not do; what the incumbent processed;
// what the native lane appended of observations and how often it asked.
const RECEIPTS: readonly string[] = [
  "a-contended=contended | contended",
  "a-idle=ran 0 0 0 0 | processed 0 |  | asked 0",
  "a-interval=ran 0 0 0 0 | not due",
  "b-imported=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 6; recorded 40; refreshed 1; source-payload-chunk-recorded 6 | asked 2",
  "b-imported-says=completed attempt 1 completed 1/1 imported 1 observed 41 requested 1 | set:tsp imported 41",
  "b-again=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 12; recorded 40; refreshed 42; source-payload-chunk-recorded 12 | asked 2",
  "b-again-says=completed attempt 1 completed 1/1 imported 1 observed 41 requested 1 | set:tsp imported 41",
  "b-changed=ran 1 1 1 0 | processed 1 | changed 2; normalized-evidence-chunk-recorded 18; recorded 52; refreshed 66; source-payload-chunk-recorded 18 | asked 1",
  "b-changed-says=completed attempt 1 completed 1/1 imported 1 observed 38 requested 1 | set:tsp imported 38",
  "b-changed-again=ran 1 1 1 0 | processed 1 | changed 2; normalized-evidence-chunk-recorded 24; recorded 52; refreshed 104; source-payload-chunk-recorded 24 | asked 1",
  "b-changed-again-says=completed attempt 1 completed 1/1 imported 1 observed 38 requested 1 | set:tsp imported 38",
  "b-card=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "b-card-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | card:c7 imported 1",
  "b-pictures=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "b-pictures-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "b-named=ran 1 1 1 0 | processed 1 | recorded 7 | asked 1",
  "b-named-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "b-deck=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "b-deck-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:wc97-jk imported 2",
  "b-deck-card=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 1 | asked 1",
  "b-deck-card-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | card:c61 imported 1",
  "b-deck-bio=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 1 | asked 1",
  "b-deck-bio-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:c62 failed 0 This is a player's bio, a deck list, a blank card or an advert from a World Championship deck, so it is not imported.",
  "b-deck-year=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 1 | asked 0",
  "b-deck-year-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:WC97 failed 0 World Championship Decks 1997 (wc97) is imported one deck at a time, because each deck is a set of its own. Choose one of wc97-js, wc97-jk, wc97-pm, wc97-sg.",
  "b-deck-years=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 1 | asked 0",
  "b-deck-years-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:wc97,ptc failed 0 'wc97,ptc' is not a Scryfall set code. Accept the set that provider discovery found, or enter its code.",
  "b-deck-mixed=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 1 | asked 1",
  "b-deck-mixed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 World Championship Decks 1997 (wc97) is imported one deck at a time, because each deck is a set of its own. Choose one of wc97-js, wc97-jk, wc97-pm, wc97-sg.",
  "b-unreadable=ran 1 1 1 0 | processed 1 | recorded 9 | asked 1",
  "b-unreadable-says=completed attempt 1 completed 1/1 imported 1 observed 9 requested 1 | set:tsp imported 9",
  "b-unreadable-again=ran 1 1 1 0 | processed 1 | recorded 9; refreshed 9 | asked 1",
  "b-unreadable-again-says=completed attempt 1 completed 1/1 imported 1 observed 9 requested 1 | set:tsp imported 9",
  "b-unreadable-changed=ran 1 1 1 0 | processed 1 | recorded 11; refreshed 16 | asked 1",
  "b-unreadable-changed-says=completed attempt 1 completed 1/1 imported 1 observed 9 requested 1 | set:tsp imported 9",
  "b-unreadable-pictures=ran 1 1 1 0 | processed 1 | recorded 20; refreshed 16 | asked 1",
  "b-unreadable-pictures-says=completed attempt 1 completed 1/1 imported 1 observed 9 requested 1 | set:tsp imported 9",
  "c-not-found=ran 1 1 1 0 | processed 1 |  | asked 1",
  "c-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (HTTP 404).",
  "c-busy=ran 1 1 1 0 | processed 1 |  | asked 1",
  "c-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (HTTP 429).",
  "c-hung-up=ran 1 1 1 0 | processed 1 |  | asked 2",
  "c-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (UND_ERR_SOCKET).",
  "c-cut-short=ran 1 1 1 0 | processed 1 |  | asked 1",
  "c-cut-short-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 returned invalid JSON (HTTP 200, UND_ERR_SOCKET).",
  "c-page=ran 1 1 1 0 | processed 1 |  | asked 1",
  "c-page-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 returned invalid JSON (HTTP 200).",
  "c-list=ran 1 1 1 0 | processed 1 |  | asked 1",
  "c-list-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall card payload is missing id.",
  "c-empty=ran 1 1 1 0 | processed 1 |  | asked 1",
  "c-empty-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:tsp skipped 0 No provider payloads found for Time Spiral.",
  "c-marked=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "c-marked-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "c-nameless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "c-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog provider 'scryfall' source observation normalization failed at normalizedObservation.fields.name.selector.selectors.1.nullPolicy, normalizedObservation.fields.name.selector, normalizedObservation.fields.setName.selector.nullPolicy, normalizedObservation.fields.expansionName.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.setName.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.printedProductName.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.name.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.setName.selector.nullPolicy, normalizedObservation.fields.name, normalizedObservation.fields.setName: Provider field 'card.name' resolved to null. Required coalesce selector did not resolve any provider field. Provider field 'card.set_name' resolved to null. Provider field 'card.set_name' resolved to null. Provider field 'card.set_name' resolved to null. Provider field 'card.name' resolved to null. Provider field 'card.name' resolved to null. Provider field 'card.set_name' resolved to null. Normalized observation field 'name' must resolve to a non-empty string. Normalized observation field 'setName' must resolve to a non-empty string.",
  "c-second-page=ran 1 1 1 0 | processed 1 |  | asked 2",
  "c-second-page-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 2 failed (HTTP 500).",
  "c-rejected=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "c-rejected-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Only observed, changed, or promoted source observations can be refreshed.",
  "d-contextless=ran 1 1 1 0 | failed attempt 1 failed 0/0 Source Observation integration job is missing claim context. | Source Observation integration job is missing claim context. | running attempt 1 queued 0/0",
  "d-unknown-version=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-unknown-version-says=failed attempt 1 failed 0/0 Catalog provider profile version scryfall@none from the integration job snapshot was not found. | ",
  "d-another-unit=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-another-unit-says=failed attempt 1 failed 0/0 Catalog provider profile version scryfall@2026.06.19 from the integration job snapshot was not found. | ",
  "d-unpinned=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "d-unpinned-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "d-several=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-several-says=failed attempt 1 failed 0/0 Catalog provider 'scryfall' has multiple active profile units for no profileKey or ingestionUnitKey. Select a profileKey or ingestionUnitKey. Active versions: scryfall/mtg-card-image-evidence@2026.06.19 (scryfall:mtg:single-card:image-evidence), scryfall/mtg-card-print-reference-data@2026.06.19 (scryfall:mtg:single-card:reference-data). | ",
  "d-no-provider=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-no-provider-says=failed attempt 1 failed 0/0 Provider 'none' does not support background import. | ",
  "d-setless=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-setless-says=failed attempt 1 failed 0/0 Provider 'scryfall' integration unit 'scryfall:mtg:single-card:reference-data' import requires a set code or card id. | ",
  "d-retired=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-retired-says=failed attempt 1 failed 1/1 failed TCGplayer server transport is retired; use the browser handoff. | ",
  "d-exhausted=ran 1 0 0 1 | processed 0 |  | asked 0",
  "d-exhausted-says=failed attempt 10 queued 0/0 Durable job retry attempts exhausted. | ",
  "d-imports-off=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-imports-off-says=failed attempt 1 failed 0/0 Catalog integration imports are disabled for the configured provider scope. | ",
  "d-unit-off=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-unit-off-says=failed attempt 1 failed 0/0 Catalog integration imports are disabled for the configured ingestion-unit scope. | ",
  "d-provider-off=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-provider-off-says=failed attempt 1 failed 0/0 Provider adapter access is disabled for the configured provider scope. | ",
  "d-emergency-stop=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-emergency-stop-says=failed attempt 1 failed 0/0 Provider API emergency stop is active for the configured provider scope. | ",
  "d-emergency-unit=ran 1 1 1 0 | processed 1 |  | asked 0",
  "d-emergency-unit-says=failed attempt 1 failed 0/0 Provider API emergency stop is active for the configured ingestion-unit scope. | ",
  "d-worker-off=not due | processed 0 | queued attempt 0 queued 0/0",
  "d-unknown-setting=settings refused",
  "e-settled=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "e-settled-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3 3 of 3 imported products got no merge candidate: 3 match no accepted scope mapping.",
  "e-settled-again=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "e-settled-again-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3 3 of 3 imported products got no merge candidate: 3 match no accepted scope mapping.",
  "e-settled-changed=ran 1 1 1 0 | processed 1 | recorded 3; refreshed 1 | asked 1",
  "e-settled-changed-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3 3 of 3 imported products got no merge candidate: 3 match no accepted scope mapping.",
  "e-settled-scope=settled completed 3 1 1 0 digest",
  "e-settled-exhausted=ran 1 0 0 1 | processed 0 | recorded 3; refreshed 1 | asked 0",
  "e-settled-exhausted-says=failed attempt 10 queued 0/0 Durable job retry attempts exhausted. | ",
  "e-settled-exhausted-scope=failed failed 3 1 1 0 digest Durable job retry attempts exhausted.",
  "e-settled-retired=ran 1 1 1 0 | processed 1 | recorded 3; refreshed 1 | asked 0",
  "e-settled-retired-says=failed attempt 1 failed 1/1 failed TCGplayer server transport is retired; use the browser handoff. | ",
  "e-settled-retired-scope=failed failed 0 0 1 1 digest TCGplayer server transport is retired; use the browser handoff.",
  "e-partial=ran 1 1 1 0 | processed 1 |  | asked 1",
  "e-partial-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (HTTP 500).",
  "e-partial-again=ran 1 1 1 0 | processed 1 |  | asked 1",
  "e-partial-again-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (HTTP 500).",
  "e-partial-changed=ran 1 1 1 0 | processed 1 |  | asked 1",
  "e-partial-changed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (HTTP 500).",
  "e-partial-scope=failed partial 0 0 1 1 digest",
  "e-partial-exhausted=ran 1 0 0 1 | processed 0 |  | asked 0",
  "e-partial-exhausted-says=failed attempt 10 queued 0/0 Durable job retry attempts exhausted. | ",
  "e-partial-exhausted-scope=failed failed 0 0 1 1 digest Durable job retry attempts exhausted.",
  "e-partial-retired=ran 1 1 1 0 | processed 1 |  | asked 0",
  "e-partial-retired-says=failed attempt 1 failed 1/1 failed TCGplayer server transport is retired; use the browser handoff. | ",
  "e-partial-retired-scope=failed failed 0 0 1 1 digest TCGplayer server transport is retired; use the browser handoff.",
  "e-no-run=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "e-no-run-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1 1 of 1 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "e-no-unit=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 1 | asked 1",
  "e-no-unit-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1 1 of 1 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "f-beside=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "f-beside-says=completed attempt 10 completed 2/2 imported 2 observed 5 requested 2 | set:lea imported 4; set:tsp imported 1",
  "f-done=ran 1 1 1 0 | processed 1 |  | asked 0",
  "f-done-says=completed attempt 10 completed 2/2 failed 1 imported 1 observed 4 requested 2 | set:lea imported 4; set:tsp failed 0 No.",
  "g-claimed=ran 0 0 0 0 | processed 0 |  | asked 0",
  "g-claimed-says=running attempt 1 queued 0/0 | ",
  "g-lapsed=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 1 requested 1",
  "h-stopped=ran 1 1 1 0 | queued attempt 0 processing 0/1 | recorded 50",
  "h-stopped-finished=ran 1 1 1 0 | processed 1 | completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60",
  "h-stopped-facts=recorded 60 | recorded 60",
  "h-crashed=crashed | running attempt 1 processing 0/1 | recorded 25",
  "h-crashed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60",
  "h-crashed-facts=recorded 60 | recorded 60",
  "h-deposed=lease lost | running attempt 1 processing 0/1 | recorded 25",
  "h-deposed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60",
  "h-deposed-facts=recorded 60 | recorded 60",
  "h-run-stopped=ran 1 1 1 0 | queued attempt 0 processing 0/1 | recorded 50",
  "h-run-stopped-finished=ran 1 1 1 0 | processed 1 | completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60 60 of 60 imported products got no merge candidate: 60 match no accepted scope mapping.",
  "h-run-stopped-facts=recorded 60 | recorded 60",
  "h-run-crashed=crashed | running attempt 1 processing 0/1 | recorded 25",
  "h-run-crashed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60 60 of 60 imported products got no merge candidate: 60 match no accepted scope mapping.",
  "h-run-crashed-facts=recorded 60 | recorded 60",
  "h-run-deposed=lease lost | running attempt 1 processing 0/1 | recorded 25",
  "h-run-deposed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60 60 of 60 imported products got no merge candidate: 60 match no accepted scope mapping.",
  "h-run-deposed-facts=recorded 60 | recorded 60",
  "h-stopped-asking=ran 1 1 1 0 | queued attempt 0 processing 0/1 | ",
  "i-robbed=ran 1 0 0 0 | running attempt 1 processing 0/1 | ",
  "j-passing=ran 1 0 0 1 | queued attempt 4 processing 0/1 | recorded 25",
  "j-passing-last=ran 1 1 1 0 | completed attempt 5 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog's database did not take what the provider sent.",
  "j-passing-incumbent=processed 1 | completed attempt 4 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Retryable Postgres conflict while appending events. | recorded 29",
  "j-refused=ran 1 1 1 0 | completed attempt 4 completed 1/1 failed 1 requested 1 | recorded 25",
  "j-refused-last=ran 0 0 0 0 | completed attempt 4 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Provider adapter import failed.",
  "j-refused-incumbent=processed 1 | completed attempt 4 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Failed to append events to Postgres event store. | recorded 29",
  "j-mended=ran 1 0 0 1 | queued attempt 1 processing 0/1 | recorded 25",
  "j-mended-again=ran 1 1 1 0 | completed attempt 2 completed 1/1 imported 1 observed 30 requested 1 | recorded 30 | processed 1",
  "k-woke=ran 1 1 1 0",
  "k-incumbent=processed 1 | completed attempt 1 completed 1/1 imported 1 observed 3 requested 1",
  "k-wakes=3 | 3",
  "l-meanwhile=contended | contended",
  "l-turn=ran 1 1 1 0 | processed 1",
  "l-incumbent-stopped=processed 0 | recorded 29",
  "l-handed-over=ran 1 1 1 0 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | recorded 60 | processed 1",
  "m-elsewhere=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 2 is not at an address of its own. | ",
  "m-led-away=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 failed (HTTP 302). | ",
  "m-led-on=ran 1 1 1 0 | completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1 | recorded 1",
  "m-endless=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 was not read: the set is longer than 64 MiB. | ",
  "m-late=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Scryfall /cards/search page 1 was not read: the set took longer than 40 seconds. | ",
  "n-created=ran 1 1 1 0 | processed 1 | recorded 14 | asked 1",
  "n-created-says=completed attempt 1 completed 1/1 imported 1 observed 14 requested 1 | set:tsp imported 14 1 of 14 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "n-created-decided=created has-conflicts c8+c9 name-mismatch rarity-mismatch image-source-differs; created ready c1; created ready c11; created ready c12; created ready c2; created ready c3; created ready c4; created ready c5; created ready c5_etched; created ready c5_foil; created ready c6 shared-external-catalog-item-reference; created ready c7 shared-external-catalog-item-reference",
  "n-again=ran 1 1 1 0 | processed 1 | recorded 14 | asked 1",
  "n-again-says=completed attempt 1 completed 1/1 imported 1 observed 14 requested 1 | set:tsp imported 14 1 of 14 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "n-again-decided=",
  "n-another-run=ran 1 1 1 0 | processed 1 | recorded 14; refreshed 14 | asked 1",
  "n-another-run-says=completed attempt 1 completed 1/1 imported 1 observed 14 requested 1 | set:tsp imported 14 1 of 14 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "n-another-run-decided=refreshed has-conflicts c8+c9 name-mismatch rarity-mismatch image-source-differs; refreshed ready c1; refreshed ready c11; refreshed ready c12; refreshed ready c2; refreshed ready c3; refreshed ready c4; refreshed ready c5; refreshed ready c5_etched; refreshed ready c5_foil; refreshed ready c6 shared-external-catalog-item-reference; refreshed ready c7 shared-external-catalog-item-reference",
  "n-projected=ran 1 1 1 0 | processed 1 | recorded 14; refreshed 14 | asked 1",
  "n-projected-says=completed attempt 1 completed 1/1 imported 1 observed 14 requested 1 | set:tsp imported 14 1 of 14 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "n-projected-decided=",
  "n-changed=ran 1 1 1 0 | processed 1 | recorded 22; refreshed 14 | asked 1",
  "n-changed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh would leave an existing candidate stale after re-keying: cand_35a955dc5a72829d3bf4ca68 (ready) keeps Source Observations this import no longer places in it; import failed closed.",
  "n-changed-decided=",
  "n-by-code=ran 1 1 1 0 | processed 1 | recorded 60 | asked 1",
  "n-by-code-says=completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60",
  "n-by-code-decided=created ready c1; created ready c10; created ready c11; created ready c12; created ready c13; created ready c14; created ready c15; created ready c16; created ready c17; created ready c18; created ready c19; created ready c2; created ready c20; created ready c21; created ready c22; created ready c23; created ready c24; created ready c25; created ready c26; created ready c27; created ready c28; created ready c29; created ready c3; created ready c30; created ready c31; created ready c32; created ready c33; created ready c34; created ready c35; created ready c36; created ready c37; created ready c38; created ready c39; created ready c4; created ready c40; created ready c41; created ready c42; created ready c43; created ready c44; created ready c45; created ready c46; created ready c47; created ready c48; created ready c49; created ready c5; created ready c50; created ready c51; created ready c52; created ready c53; created ready c54; created ready c55; created ready c56; created ready c57; created ready c58; created ready c59; created ready c6; created ready c60; created ready c7; created ready c8; created ready c9",
  "n-unplaced=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "n-unplaced-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2 2 of 2 imported products got no merge candidate: 2 match no accepted scope mapping.",
  "n-unplaced-decided=",
  "n-placed-twice=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "n-placed-twice-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3 2 of 3 imported products got no merge candidate: 2 match more than one Catalog scope.",
  "n-placed-twice-decided=created ready scryfall_card_ja_c10",
  "n-placed-elsewhere=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "n-placed-elsewhere-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2 2 of 2 imported products got no merge candidate: 2 match no accepted scope mapping.",
  "n-placed-elsewhere-decided=",
  "n-set-and-series=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "n-set-and-series-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2",
  "n-set-and-series-decided=created ready c2; refreshed ready m1+c1",
  "n-series-alone=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "n-series-alone-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2",
  "n-series-alone-decided=created ready c1; created ready c2",
  "o-joined=ran 1 1 1 0 | processed 1 | recorded 7 | asked 1",
  "o-joined-says=completed attempt 1 completed 1/1 imported 1 observed 7 requested 1 | set:tsp imported 7",
  "o-joined-decided=created ready c5; created ready c6; created ready c7; refreshed has-conflicts m2+c2 name-mismatch rarity-mismatch image-source-differs; refreshed has-conflicts m33+c3 merge-identity-mismatch name-mismatch collectorNumber-mismatch repeated-external-catalog-item-reference; refreshed has-conflicts m44+m4+m5+c4 name-mismatch multiple-existing-catalog-items; refreshed ready m1+c1",
  "o-joined-again=ran 1 1 1 0 | processed 1 | recorded 7; refreshed 7 | asked 1",
  "o-joined-again-says=completed attempt 1 completed 1/1 imported 1 observed 7 requested 1 | set:tsp imported 7",
  "o-joined-again-decided=refreshed has-conflicts c2+m2 name-mismatch rarity-mismatch image-source-differs; refreshed has-conflicts c3+m33 merge-identity-mismatch name-mismatch collectorNumber-mismatch repeated-external-catalog-item-reference; refreshed has-conflicts c4+m44+m4+m5 name-mismatch multiple-existing-catalog-items; refreshed ready c1+m1; refreshed ready c5; refreshed ready c6; refreshed ready c7",
  "o-unseen=ran 1 1 1 0 | processed 1 | recorded 7 | asked 1",
  "o-unseen-says=completed attempt 1 completed 1/1 imported 1 observed 7 requested 1 | set:tsp imported 7",
  "o-unseen-decided=created ready c5; created ready c6; created ready c7; refreshed has-conflicts m2+c2 name-mismatch rarity-mismatch image-source-differs; refreshed has-conflicts m33+c3 merge-identity-mismatch name-mismatch collectorNumber-mismatch repeated-external-catalog-item-reference; refreshed has-conflicts m44+m4+m5+c4 name-mismatch multiple-existing-catalog-items; refreshed ready m1+c1; refreshed ready m3; refreshed ready m6",
  "o-unseen-again=ran 1 1 1 0 | processed 1 | recorded 7; refreshed 7 | asked 1",
  "o-unseen-again-says=completed attempt 1 completed 1/1 imported 1 observed 7 requested 1 | set:tsp imported 7",
  "o-unseen-again-decided=refreshed has-conflicts c2+m2 name-mismatch rarity-mismatch image-source-differs; refreshed has-conflicts c3+m33 merge-identity-mismatch name-mismatch collectorNumber-mismatch repeated-external-catalog-item-reference; refreshed has-conflicts c4+m44+m4+m5 name-mismatch multiple-existing-catalog-items; refreshed ready c1+m1; refreshed ready c5; refreshed ready c6; refreshed ready c7",
  "p-first=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "p-first-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:tsp imported 4",
  "p-first-decided=created ready c1; created ready c2; created ready c3; created ready c4",
  "p-renumbered=ran 1 1 1 0 | processed 1 | recorded 5 | asked 1",
  "p-renumbered-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:tsp imported 4",
  "p-renumbered-decided=refreshed ready c1",
  "p-joined=ran 1 1 1 0 | processed 1 | recorded 6 | asked 1",
  "p-joined-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:tsp imported 4",
  "p-joined-decided=refreshed has-conflicts c3+c2 name-mismatch image-source-differs; superseded scryfall_card_en_c2",
  "p-parted=ran 1 1 1 0 | processed 1 | recorded 7 | asked 1",
  "p-parted-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:tsp imported 4",
  "p-parted-decided=refreshed ready c2; refreshed ready c3",
  "p-back=ran 1 1 1 0 | processed 1 | recorded 8 | asked 1",
  "p-back-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_e72b36a67dffda47f457f5e4 (ready) continues a re-keyed identity, so this import cannot give its stream to another identity's Source Observations; a supported review transition is needed; import failed closed.",
  "p-back-decided=",
  "p-moved-on=ran 1 1 1 0 | processed 1 | recorded 9 | asked 1",
  "p-moved-on-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:tsp imported 4",
  "p-moved-on-decided=refreshed ready c1",
  "p-taken=ran 1 1 1 0 | processed 1 | recorded 10 | asked 1",
  "p-taken-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_e72b36a67dffda47f457f5e4 (ready) continues a re-keyed identity, so this import cannot give its stream to another identity's Source Observations; a supported review transition is needed; import failed closed.",
  "p-taken-decided=",
  "p-traded=ran 1 1 1 0 | processed 1 | recorded 12 | asked 1",
  "p-traded-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "p-traded-decided=refreshed ready c2; refreshed ready c3; refreshed ready c4",
  "p-one=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "p-one-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "p-one-decided=created has-conflicts c5+c6 name-mismatch image-source-differs; created ready c7",
  "p-handed=ran 1 1 1 0 | processed 1 | recorded 5 | asked 1",
  "p-handed-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "p-handed-decided=created ready c7; refreshed ready c5; refreshed ready c6",
  "p-handed-again=ran 1 1 1 0 | processed 1 | recorded 5 | asked 1",
  "p-handed-again-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "p-handed-again-decided=",
  "q-first=ran 1 1 1 0 | processed 1 | recorded 8 | asked 1",
  "q-first-says=completed attempt 1 completed 1/1 imported 1 observed 8 requested 1 | set:tsp imported 8",
  "q-first-decided=created ready c1; created ready c2; created ready c3; created ready c4; created ready c5; created ready c6; created ready c7; created ready c8",
  "q-unchanged=ran 1 1 1 0 | processed 1 | recorded 8 | asked 1",
  "q-unchanged-says=completed attempt 1 completed 1/1 imported 1 observed 8 requested 1 | set:tsp imported 8",
  "q-unchanged-decided=refreshed ready c7",
  "q-renamed=ran 1 1 1 0 | processed 1 | recorded 8; refreshed 2 | asked 1",
  "q-renamed-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2 2 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. No reviewed Catalog Item facts or identity were rewritten; non-additive evidence remains preserved under the reviewed decision.",
  "q-renamed-decided=refreshed ready c7; refreshed ready c8",
  "q-linked=ran 1 1 1 0 | processed 1 | recorded 16; refreshed 2 | asked 1",
  "q-linked-says=completed attempt 1 completed 1/1 imported 1 observed 8 requested 1 | set:tsp imported 8 6 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. 2 additive external Catalog Item references were linked to promoted Catalog Items; 1 external Catalog Item reference was already linked to its promoted Catalog Item; 2 new external Catalog Item references will be linked on the next import after their candidate promotions are applied; 1 external Catalog Item reference could not be linked because its Catalog Item cannot be modified; reviewed Catalog Item facts and identity were not rewritten.",
  "q-linked-decided=external-catalog-item-reference-linked product:1002; external-catalog-item-reference-linked product:1006; refreshed ready c7; refreshed ready c8",
  "q-linked-again=ran 1 1 1 0 | processed 1 | recorded 16; refreshed 10 | asked 1",
  "q-linked-again-says=completed attempt 1 completed 1/1 imported 1 observed 8 requested 1 | set:tsp imported 8 6 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. 3 external Catalog Item references were already linked to promoted Catalog Items; 2 new external Catalog Item references will be linked on the next import after their candidate promotions are applied; 1 external Catalog Item reference could not be linked because its Catalog Item cannot be modified; reviewed Catalog Item facts and identity were not rewritten.",
  "q-linked-again-decided=refreshed ready c7; refreshed ready c8",
  "q-without=ran 1 1 1 0 | processed 1 | recorded 24; refreshed 10 | asked 1",
  "q-without-says=completed attempt 1 completed 1/1 imported 1 observed 8 requested 1 | set:tsp imported 8",
  "q-without-decided=refreshed ready c7; refreshed ready c8",
  "q-one-linked=ran 1 1 1 0 | processed 1 | recorded 25; refreshed 10 | asked 1",
  "q-one-linked-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1 1 reviewed Catalog Merge Candidate kept its decision although provider evidence changed. 1 additive external Catalog Item reference was linked to its promoted Catalog Item; reviewed Catalog Item facts and identity were not rewritten.",
  "q-one-linked-decided=external-catalog-item-reference-linked product:77; refreshed ready c7; refreshed ready c8",
  "q-pending=ran 1 1 1 0 | processed 1 | recorded 27; refreshed 10 | asked 1",
  "q-pending-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2 2 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. 2 new external Catalog Item references will be linked on the next import after their candidate promotions are applied; reviewed Catalog Item facts and identity were not rewritten.",
  "q-pending-decided=",
  "q-refused=ran 1 1 1 0 | processed 1 | recorded 28; refreshed 10 | asked 1",
  "q-refused-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1 1 reviewed Catalog Merge Candidate kept its decision although provider evidence changed. 1 external Catalog Item reference could not be linked because its Catalog Item cannot be modified; reviewed Catalog Item facts and identity were not rewritten.",
  "q-refused-decided=",
  "q-grown=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "q-grown-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_310fb3b8e285aafcc849f52e (deferred) carries review state, and this import re-keys its Source Observations into cand_92574f39f7b66725908ecccb, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "q-grown-decided=",
  "q-grown-again=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "q-grown-again-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_310fb3b8e285aafcc849f52e (deferred) carries review state, and this import re-keys its Source Observations into cand_92574f39f7b66725908ecccb, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "q-grown-again-decided=",
  "q-grown-other=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "q-grown-other-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_310fb3b8e285aafcc849f52e (deferred) carries review state, and this import re-keys its Source Observations into cand_92574f39f7b66725908ecccb, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "q-grown-other-decided=",
  "q-grown-other-again=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "q-grown-other-again-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_310fb3b8e285aafcc849f52e (deferred) carries review state, and this import re-keys its Source Observations into cand_92574f39f7b66725908ecccb, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "q-grown-other-again-decided=",
  "r-rekeyed=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-rekeyed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_e72b36a67dffda47f457f5e4 (deferred) carries review state, and this import re-keys its Source Observations into cand_cb4272edd11169e136169c25, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "r-rekeyed-decided=",
  "r-promoted-rekeyed=ran 1 1 1 0 | processed 1 | recorded 5 | asked 1",
  "r-promoted-rekeyed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_e72b36a67dffda47f457f5e4 (promoted) carries review state, and this import re-keys its Source Observations into cand_cb4272edd11169e136169c25, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "r-promoted-rekeyed-decided=",
  "r-into-promoted=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-into-promoted-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_e72b36a67dffda47f457f5e4 re-keys into reviewed candidate cand_50ab458572396ea503afbcc7 (promoted) with changed facts; a supported review transition is needed; import failed closed.",
  "r-into-promoted-decided=",
  "r-into-deferred=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-into-deferred-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_50ab458572396ea503afbcc7 (deferred) carries review state, and this import would move Source Observations scryfall_card_en_c1 into it from cand_e72b36a67dffda47f457f5e4. A supported review transition is needed before this import can continue; import failed closed.",
  "r-into-deferred-decided=",
  "r-emptied=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-emptied-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2",
  "r-emptied-decided=refreshed has-conflicts c3+c2 name-mismatch image-source-differs; refreshed ready c1; superseded scryfall_card_en_c2",
  "r-into-emptied=ran 1 1 1 0 | processed 1 | recorded 5 | asked 1",
  "r-into-emptied-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_50ab458572396ea503afbcc7 (stale) carries review state, and this import would move Source Observations scryfall_card_en_c3 into it from cand_ba63a1b7250fcb10da8a4716. A supported review transition is needed before this import can continue; import failed closed.",
  "r-into-emptied-decided=",
  "r-together=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-together-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2",
  "r-together-decided=refreshed has-conflicts c1+c5 name-mismatch image-source-differs; refreshed ready c2; refreshed ready c3",
  "r-parted-reviewed=ran 1 1 1 0 | processed 1 | recorded 5 | asked 1",
  "r-parted-reviewed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate cand_e72b36a67dffda47f457f5e4 (deferred) carries review state, and this import re-keys its Source Observations into cand_d4534d80638c5cba87b0e09c, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
  "r-parted-reviewed-decided=",
  "r-both=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-both-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2",
  "r-both-decided=refreshed ready c1+c5 image-source-differs; refreshed ready c2; refreshed ready c3",
  "r-less-than-promoted=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-less-than-promoted-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Terminal Catalog Merge Candidates cannot be changed.",
  "r-less-than-promoted-decided=",
  "r-no-longer-placed=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-no-longer-placed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh would leave an existing candidate stale after re-keying: cand_976ad56c2cf5bd482bb61c3c (ready) keeps Source Observations this import no longer places in it; import failed closed.",
  "r-no-longer-placed-decided=",
  "r-placed-elsewhere=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-placed-elsewhere-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh crossed outside the touched scopes; import failed closed.",
  "r-placed-elsewhere-decided=",
  "r-unproven=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-unproven-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh could not prove every existing member row; import failed closed.",
  "r-unproven-decided=",
  "r-two-of-one=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-two-of-one-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidates cand_x and cand_y both continue one re-keyed identity; a supported review transition is needed before this import can continue; import failed closed.",
  "r-two-of-one-decided=",
  "r-one-in-two=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-one-in-two-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidates cand_x and cand_e72b36a67dffda47f457f5e4 both hold one identity; a supported review transition is needed before this import can continue; import failed closed.",
  "r-one-in-two-decided=",
  "r-held-elsewhere=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-held-elsewhere-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh would place an observation in multiple candidates: scryfall_card_en_c1 is held by cand_e72b36a67dffda47f457f5e4 (ready) and cand_x. A supported review transition is needed; import failed closed.",
  "r-held-elsewhere-decided=",
  "r-legacy-run=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-legacy-run-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog sync run ID cannot use the retired legacy marker.",
  "r-legacy-run-decided=",
  "r-members=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "r-members-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "r-members-decided=created has-conflicts c1+c2 name-mismatch image-source-differs; created ready c3",
  "r-rejected=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-rejected-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:tsp imported 2",
  "r-rejected-decided=created ready c4; refreshed has-conflicts c2+c1 name-mismatch image-source-differs; refreshed ready c3",
  "r-rejected-seen=ran 1 1 1 0 | processed 1 | recorded 4 | asked 1",
  "r-rejected-seen-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh would leave an existing candidate stale after re-keying: cand_ba63a1b7250fcb10da8a4716 (ready) keeps Source Observations this import no longer places in it; import failed closed.",
  "r-rejected-seen-decided=",
  "s-sealed=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "s-sealed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "s-sealed-decided=created ready c1",
  "s-unlisted=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "s-unlisted-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog Merge Candidate refresh would leave an existing candidate stale after re-keying: cand_0d7fd5c331fb516455775c2e (ready) keeps Source Observations this import no longer places in it; import failed closed.",
  "s-unlisted-decided=",
  "s-unnamed=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "s-unnamed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "s-unnamed-decided=created ready c1",
  "s-unnamed-again=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 1 | asked 1",
  "s-unnamed-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "s-unnamed-again-decided=refreshed ready c1",
  "s-unnamed-two=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "s-unnamed-two-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "s-unnamed-two-decided=created ready c1; created ready s1; created ready s2; superseded s1+s2",
  "s-unnamed-two-again=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 1 | asked 1",
  "s-unnamed-two-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "s-unnamed-two-again-decided=refreshed ready c1",
  "t-stopped=ran 1 1 1 0 | queued attempt 0 processing 0/1 | created 25",
  "t-stopped-finished=ran 1 1 1 0 | processed 1 | completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | created 60",
  "t-crashed=crashed | running attempt 1 processing 0/1 | created 50",
  "t-crashed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | created 60",
  "t-robbed=ran 1 0 0 0 | running attempt 1 processing 0/1 | created 25",
  "t-robbed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | created 60",
  "t-exchange-stopped=ran 1 1 1 0 | queued attempt 0 processing 0/1 | created 4; refreshed 2",
  "t-exchange-stopped-finished=ran 1 1 1 0 | processed 1 | completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | created 4; refreshed 4",
  "t-exchange-crashed=crashed | running attempt 1 processing 0/1 | created 4; refreshed 2",
  "t-exchange-crashed-finished=ran 1 1 1 0 | processed 1 | completed attempt 2 completed 1/1 imported 1 observed 4 requested 1 | created 4; refreshed 4",
  "t-reviewed=ran 1 1 1 0 | completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | set:tsp imported 60",
  "t-reviewed-last=created promoted",
  "ja-cards=ran 1 1 1 0 | processed 1 | recorded 38; source-payload-chunk-recorded 3 | asked 1",
  "ja-cards-says=completed attempt 1 completed 1/1 imported 1 observed 38 requested 1 | set:tsp imported 38",
  "ja-cards-again=ran 1 1 1 0 | processed 1 | recorded 38; refreshed 38; source-payload-chunk-recorded 6 | asked 1",
  "ja-cards-again-says=completed attempt 1 completed 1/1 imported 1 observed 38 requested 1 | set:TsP imported 38",
  "ja-set=ran 1 1 1 0 | processed 1 | recorded 39; refreshed 38; source-payload-chunk-recorded 6 | asked 1",
  "ja-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "ja-set-again=ran 1 1 1 0 | processed 1 | recorded 39; refreshed 39; source-payload-chunk-recorded 6 | asked 1",
  "ja-set-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "ja-cards-changed=ran 1 1 1 0 | processed 1 | recorded 42; refreshed 39; source-payload-chunk-recorded 6 | asked 1",
  "ja-cards-changed-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "ja-set-changed=ran 1 1 1 0 | processed 1 | recorded 43; refreshed 39; source-payload-chunk-recorded 6 | asked 1",
  "ja-set-changed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "ja-no-meta=ran 1 1 1 0 | processed 1 | recorded 44; refreshed 39; source-payload-chunk-recorded 6 | asked 1",
  "ja-no-meta-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "ja-null-meta=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "ja-null-meta-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "ja-by-name=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 1 | asked 1",
  "ja-by-name-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "jb-run=ran 1 1 1 0 | processed 1 | recorded 13; source-payload-chunk-recorded 3 | asked 1",
  "jb-run-says=completed attempt 1 completed 1/1 imported 1 observed 13 requested 1 | set:tsp imported 13",
  "jb-run-again=ran 1 1 1 0 | processed 1 | recorded 13; source-payload-chunk-recorded 3 | asked 1",
  "jb-run-again-says=completed attempt 1 completed 1/1 imported 1 observed 13 requested 1 | set:tsp imported 13",
  "jc-not-found=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 MTGJSON request failed with HTTP 404.",
  "jc-busy=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 MTGJSON request failed with HTTP 429.",
  "jc-hung-up=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 fetch failed",
  "jc-cut-short=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-cut-short-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 terminated",
  "jc-marked=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "jc-marked-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "jc-empty=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-empty-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 MTGJSON set 'tsp' response did not include data.",
  "jc-no-data=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-no-data-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 MTGJSON set 'tsp' response did not include data.",
  "jc-a-list=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-a-list-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:tsp skipped 0 No provider payloads found for Time Spiral.",
  "jc-no-cards=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-no-cards-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:tsp skipped 0 No provider payloads found for Time Spiral.",
  "jc-null-cards=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-null-cards-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:tsp skipped 0 No provider payloads found for Time Spiral.",
  "jc-nameless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "jc-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog provider 'mtgjson' source observation normalization failed at normalizedObservation.fields.name.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.printedProductName.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.name.selector.nullPolicy, normalizedObservation.fields.name: Provider field 'card.name' resolved to null. Provider field 'card.name' resolved to null. Provider field 'card.name' resolved to null. Normalized observation field 'name' must resolve to a non-empty string.",
  "jc-a-number=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "jc-a-number-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog provider 'mtgjson' source observation normalization failed at sourceObservation.observationId.selector.selectors.0.values.setCode.selector.path, sourceObservation.observationId.selector.selectors.0.values.cardUuid.selector.path, sourceObservation.observationId.selector.selectors.1.values.setCode.selector.path, sourceObservation.observationId.selector.selectors.1.values.cardUuid.selector.path, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.selectors.0.values.externalValue.selector.path, sourceObservation.externalKey.selector.selectors.1.values.externalValue.selector.path, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.name.selector.path, normalizedObservation.fields.cardNumber.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.collectorNumber.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.printedProductName.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path, normalizedObservation.hashMaterial.0.selector.fields.uuid.selector.path, normalizedObservation.hashMaterial.0.selector.fields.collectorNumber.selector.path: Required provider field 'card.uuid' was not present. Required provider field 'card.uuid' was not present. Required provider field 'card.uuid' was not present. Required provider field 'card.uuid' was not present. Required coalesce selector did not resolve any provider field. Provider mapping value must resolve to a non-empty string. Required provider field 'card.uuid' was not present. Required provider field 'card.uuid' was not present. Required coalesce selector did not resolve any provider field. Provider mapping value must resolve to a non-empty string. Required provider field 'card.name' was not present. Required provider field 'card.number' was not present. Required provider field 'card.number' was not present. Required provider field 'card.name' was not present. Required provider field 'card.name' was not present. Required provider field 'card.uuid' was not present. Required provider field 'card.number' was not present.",
  "jc-finishes-text=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "jc-finishes-text-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:tsp imported 3",
  "jc-odd-members=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "jc-odd-members-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:tsp imported 1",
  "jc-set-nameless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-set-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog provider 'mtgjson' source observation normalization failed at normalizedObservation.fields.setName.selector.nullPolicy, normalizedObservation.fields.expansionName.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.setName.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.setName.selector.nullPolicy, normalizedObservation.fields.setName: Provider field 'set.name' resolved to null. Provider field 'set.name' resolved to null. Provider field 'set.name' resolved to null. Provider field 'set.name' resolved to null. Normalized observation field 'setName' must resolve to a non-empty string.",
  "jc-codeless-set=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-codeless-set-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 Catalog provider 'mtgjson' source observation normalization failed at sourceObservation.observationId.selector.selectors.0.values.setCode.selector.nullPolicy, sourceObservation.observationId.selector.selectors.0.values.cardUuid.selector.nullPolicy, sourceObservation.observationId.selector.selectors.1.values.setCode.selector.nullPolicy, sourceObservation.observationId.selector.selectors.1.values.cardUuid.selector.nullPolicy, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.selectors.0.values.externalValue.selector.nullPolicy, sourceObservation.externalKey.selector.selectors.1.values.externalValue.selector.nullPolicy, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.setCode.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.code.selector.nullPolicy: Provider field 'set.code' resolved to null. Provider field 'set.code' resolved to null. Provider field 'set.code' resolved to null. Provider field 'set.code' resolved to null. Required coalesce selector did not resolve any provider field. Provider mapping value must resolve to a non-empty string. Provider field 'set.code' resolved to null. Provider field 'set.code' resolved to null. Required coalesce selector did not resolve any provider field. Provider mapping value must resolve to a non-empty string. Provider field 'set.code' resolved to null. Provider field 'set.code' resolved to null.",
  "jc-one-card=ran 1 1 1 0 | processed 1 |  | asked 0",
  "jc-one-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:1 failed 0 MTGJSON import planning requires setCode.",
  "jc-decks=ran 1 1 1 0 | processed 1 |  | asked 0",
  "jc-decks-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:WC97 failed 0 MTGJSON keeps World Championship Decks 1997 (wc97) in one set, but here each deck is a set of its own. Import its decks from Scryfall: wc97-js, wc97-jk, wc97-pm, wc97-sg.",
  "jc-decks-sent=ran 1 1 1 0 | processed 1 |  | asked 1",
  "jc-decks-sent-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:tsp failed 0 MTGJSON keeps World Championship Decks 1997 (wc97) in one set, but here each deck is a set of its own. Import its decks from Scryfall: wc97-js, wc97-jk, wc97-pm, wc97-sg.",
  "jd-page=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "jd-page-says=set:tsp failed 0 MTGJSON set 'tsp' cannot be read.",
  "jd-null=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "jd-null-says=set:tsp failed 0 MTGJSON set 'tsp' response did not include data.",
  "jd-cards-object=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "jd-cards-object-says=set:tsp failed 0 MTGJSON set 'tsp' cannot be read.",
  "jd-null-card=ran 1 1 1 0 | processed 1 | recorded 1 | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "jd-null-card-says=set:tsp failed 0 MTGJSON card payload cannot be read.",
  "jd-finishes-number=ran 1 1 1 0 | processed 1 | recorded 1 | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "jd-finishes-number-says=set:tsp failed 0 MTGJSON card payload cannot be read.",
  "ka-cards=ran 1 1 1 0 | processed 1 | recorded 45; source-payload-chunk-recorded 3 | asked 2",
  "ka-cards-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 Catalog provider 'ygoprodeck' source observation normalization failed at sourceObservation.observationId.selector.values.setCode.selector.nullPolicy, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.values.setCode.selector.nullPolicy, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.setCode.selector.nullPolicy, normalizedObservation.fields.cardNumber.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.setCode.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.collectorNumber.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.setCode.selector.nullPolicy: Provider field 'selectedPrint.set_code' resolved to null. Template selector could not resolve value(s): setCode. Provider mapping value must resolve to a non-empty string. Provider field 'selectedPrint.set_code' resolved to null. Template selector could not resolve value(s): setCode. Provider mapping value must resolve to a non-empty string. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null.",
  "ka-cards-again=ran 1 1 1 0 | processed 1 | recorded 45; refreshed 45; source-payload-chunk-recorded 6 | asked 2",
  "ka-cards-again-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 Catalog provider 'ygoprodeck' source observation normalization failed at sourceObservation.observationId.selector.values.setCode.selector.nullPolicy, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.values.setCode.selector.nullPolicy, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.setCode.selector.nullPolicy, normalizedObservation.fields.cardNumber.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.setCode.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.collectorNumber.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.setCode.selector.nullPolicy: Provider field 'selectedPrint.set_code' resolved to null. Template selector could not resolve value(s): setCode. Provider mapping value must resolve to a non-empty string. Provider field 'selectedPrint.set_code' resolved to null. Template selector could not resolve value(s): setCode. Provider mapping value must resolve to a non-empty string. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null. Provider field 'selectedPrint.set_code' resolved to null.",
  "ka-by-code=ran 1 1 1 0 | processed 1 | recorded 45; refreshed 45; source-payload-chunk-recorded 6 | asked 2",
  "ka-by-code-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed with HTTP 404.",
  "ka-set=ran 1 1 1 0 | processed 1 | recorded 46; refreshed 45; source-payload-chunk-recorded 6 | asked 1",
  "ka-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:SDY imported 1",
  "ka-set-again=ran 1 1 1 0 | processed 1 | recorded 46; refreshed 46; source-payload-chunk-recorded 6 | asked 1",
  "ka-set-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:SDY imported 1",
  "ka-set-name-before-code=ran 1 1 1 0 | processed 1 | recorded 47; refreshed 46; source-payload-chunk-recorded 6 | asked 1",
  "ka-set-name-before-code-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:SDY imported 1",
  "ka-set-undated=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 46; source-payload-chunk-recorded 6 | asked 1",
  "ka-set-undated-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:wad imported 1",
  "ka-set-nameless=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 46; source-payload-chunk-recorded 6 | asked 1",
  "ka-set-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:NUL failed 0 Catalog provider 'ygoprodeck' source observation normalization failed at normalizedObservation.fields.name.selector.nullPolicy, normalizedObservation.fields.setName.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.setName.selector.nullPolicy, normalizedObservation.fields.name, normalizedObservation.fields.setName: Provider field 'set.set_name' resolved to null. Provider field 'set.set_name' resolved to null. Provider field 'set.set_name' resolved to null. Normalized observation field 'name' must resolve to a non-empty string. Normalized observation field 'setName' must resolve to a non-empty string.",
  "ka-set-unknown=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 46; source-payload-chunk-recorded 6 | asked 1",
  "ka-set-unknown-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:none failed 0 YGOPRODeck set reference payload was not found for the requested scope.",
  "ka-one-card=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 47; source-payload-chunk-recorded 6 | asked 1",
  "ka-one-card-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | card:40 imported 1",
  "ka-printless=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 47; source-payload-chunk-recorded 6 | asked 1",
  "ka-printless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:45 failed 0 Catalog provider 'ygoprodeck' source observation normalization failed at sourceObservation.observationId.selector.values.setCode.selector.path, sourceObservation.observationId.selector.values.setName.selector.path, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.values.setCode.selector.path, sourceObservation.externalKey.selector.values.setName.selector.path, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.setCode.selector.path, normalizedObservation.fields.setName.selector.path, normalizedObservation.fields.cardNumber.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.setCode.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.setName.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.collectorNumber.selector.path, normalizedObservation.hashMaterial.0.selector.fields.setCode.selector.path, normalizedObservation.hashMaterial.0.selector.fields.setName.selector.path: Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_name' was not present. Template selector could not resolve value(s): setCode, setName. Provider mapping value must resolve to a non-empty string. Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_name' was not present. Template selector could not resolve value(s): setCode, setName. Provider mapping value must resolve to a non-empty string. Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_name' was not present. Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_name' was not present. Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_code' was not present. Required provider field 'selectedPrint.set_name' was not present.",
  "ka-no-such-card=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 47; source-payload-chunk-recorded 6 | asked 1",
  "ka-no-such-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:46 failed 0 YGOPRODeck request failed with HTTP 404.",
  "ka-another-card=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 47; source-payload-chunk-recorded 6 | asked 1",
  "ka-another-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:46 failed 0 YGOPRODeck card payload was not found for the requested scope.",
  "kb-run=ran 1 1 1 0 | processed 1 | recorded 15 | asked 1",
  "kb-run-says=completed attempt 1 completed 1/1 imported 1 observed 15 requested 1 | set:SDY imported 15",
  "kb-run-again=ran 1 1 1 0 | processed 1 | recorded 15 | asked 1",
  "kb-run-again-says=completed attempt 1 completed 1/1 imported 1 observed 15 requested 1 | set:SDY imported 15",
  "kc-not-found=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed with HTTP 404.",
  "kc-busy=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed with HTTP 429.",
  "kc-hung-up=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 fetch failed",
  "kc-cut-short=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-cut-short-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 terminated",
  "kc-told=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-told-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed: No card matching your query was found in the database.",
  "kc-told-later=ran 1 1 1 0 | processed 1 |  | asked 2",
  "kc-told-later-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed: Too far.",
  "kc-no-data=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-no-data-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:SDY skipped 0 No provider payloads found for Starter Deck: Yugi.",
  "kc-empty=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-empty-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:SDY skipped 0 No provider payloads found for Starter Deck: Yugi.",
  "kc-no-more=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "kc-no-more-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:SDY imported 1",
  "kc-nameless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "kc-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 Catalog provider 'ygoprodeck' source observation normalization failed at normalizedObservation.fields.name.selector.nullPolicy, normalizedObservation.fields.mergeIdentity.selector.fields.printedProductName.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.name.selector.nullPolicy, normalizedObservation.fields.name: Provider field 'card.name' resolved to null. Provider field 'card.name' resolved to null. Provider field 'card.name' resolved to null. Normalized observation field 'name' must resolve to a non-empty string.",
  "kc-idless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "kc-idless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck card payload is missing id.",
  "kc-blank-id=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-blank-id-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck card payload is missing id.",
  "kc-list-told=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-list-told-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed: Closed.",
  "kc-set-told=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-set-told-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:SDY failed 0 YGOPRODeck request failed: Closed.",
  "kc-unknown-code=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-unknown-code-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:none failed 0 YGOPRODeck set code 'none' did not resolve to a set name.",
  "kc-nameless-code=ran 1 1 1 0 | processed 1 |  | asked 1",
  "kc-nameless-code-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:nul failed 0 YGOPRODeck set code 'nul' did not resolve to a set name.",
  "kc-by-code=ran 1 1 1 0 | processed 1 | recorded 1 | asked 2",
  "kc-by-code-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:wad imported 1",
  "la-set=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "la-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "la-set-again=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 1 | asked 1",
  "la-set-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "la-set-by-name=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 2 | asked 1",
  "la-set-by-name-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "la-set-named=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 2 | asked 0",
  "la-set-named-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:Blue Eyes failed 0 'Blue Eyes' is a set name, not a YGOJSON set id. Accept the set that provider discovery found, or enter its id.",
  "la-box=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 2 | asked 1",
  "la-box-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | product:22222222-2222-4222-8222-222222222222 imported 1",
  "la-box-again=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 3 | asked 1",
  "la-box-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | product:22222222-2222-4222-8222-222222222222 imported 1",
  "la-set-changed=ran 1 1 1 0 | processed 1 | recorded 3; refreshed 3 | asked 1",
  "la-set-changed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "la-box-changed=ran 1 1 1 0 | processed 1 | recorded 3; refreshed 3 | asked 1",
  "la-box-changed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | product:22222222-2222-4222-8222-222222222222 failed 0 Catalog provider 'ygojson' source observation normalization failed at normalizedObservation.fields.name.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path, normalizedObservation.fields.name: Required provider field 'sealedProduct.name.en' was not present. Required provider field 'sealedProduct.name.en' was not present. Normalized observation field 'name' must resolve to a non-empty string.",
  "lb-run=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "lb-run-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | product:22222222-2222-4222-8222-222222222222 imported 1",
  "lb-run-again=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "lb-run-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | product:22222222-2222-4222-8222-222222222222 imported 1",
  "lc-not-found=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 YGOJSON request failed with HTTP 404.",
  "lc-busy=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 YGOJSON request failed with HTTP 503.",
  "lc-hung-up=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 fetch failed",
  "lc-cut-short=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-cut-short-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 terminated",
  "lc-another-id=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "lc-another-id-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "lc-number-id=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "lc-number-id-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "lc-null-id=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-null-id-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 Catalog provider 'ygojson' source observation normalization failed at sourceObservation.observationId.selector.values.setId.selector.nullPolicy, sourceObservation.observationId.selector.values.sealedProductId.selector.nullPolicy, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.values.externalValue.selector.nullPolicy, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.setId.selector.nullPolicy, normalizedObservation.fields.ygojsonId.selector.nullPolicy, normalizedObservation.hashMaterial.0.selector.fields.id.selector.nullPolicy: Provider field 'set.id' resolved to null. Provider field 'set.id' resolved to null. Template selector could not resolve value(s): setId. Provider mapping value must resolve to a non-empty string. Provider field 'set.id' resolved to null. Template selector could not resolve value(s): externalValue. Provider mapping value must resolve to a non-empty string. Provider field 'set.id' resolved to null. Provider field 'set.id' resolved to null. Provider field 'set.id' resolved to null.",
  "lc-blank-id=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-blank-id-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 YGOJSON set payload is missing id.",
  "lc-object-id=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-object-id-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 YGOJSON set payload is missing id.",
  "lc-nameless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 Catalog provider 'ygojson' source observation normalization failed at normalizedObservation.fields.name.selector.path, normalizedObservation.fields.setName.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path, normalizedObservation.fields.name, normalizedObservation.fields.setName: Required provider field 'set.name.en' was not present. Required provider field 'set.name.en' was not present. Required provider field 'set.name.en' was not present. Normalized observation field 'name' must resolve to a non-empty string. Normalized observation field 'setName' must resolve to a non-empty string.",
  "lc-dateless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "lc-dateless-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 imported 1",
  "lc-a-list=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-a-list-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 Catalog provider 'ygojson' source observation normalization failed at sourceObservation.observationId.selector.values.setId.selector.path, sourceObservation.observationId.selector.values.sealedProductId.selector.path, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.values.externalValue.selector.path, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.name.selector.path, normalizedObservation.fields.setId.selector.path, normalizedObservation.fields.setName.selector.path, normalizedObservation.fields.ygojsonId.selector.path, normalizedObservation.hashMaterial.0.selector.fields.id.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path: Required provider field 'set.id' was not present. Required provider field 'set.id' was not present. Template selector could not resolve value(s): setId. Provider mapping value must resolve to a non-empty string. Required provider field 'set.id' was not present. Template selector could not resolve value(s): externalValue. Provider mapping value must resolve to a non-empty string. Required provider field 'set.name.en' was not present. Required provider field 'set.id' was not present. Required provider field 'set.name.en' was not present. Required provider field 'set.id' was not present. Required provider field 'set.id' was not present. Required provider field 'set.name.en' was not present.",
  "lc-a-number=ran 1 1 1 0 | processed 1 |  | asked 1",
  "lc-a-number-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:11111111-1111-4111-8111-111111111111 failed 0 Catalog provider 'ygojson' source observation normalization failed at sourceObservation.observationId.selector.values.setId.selector.path, sourceObservation.observationId.selector.values.sealedProductId.selector.path, sourceObservation.observationId.selector, sourceObservation.observationId, sourceObservation.externalKey.selector.values.externalValue.selector.path, sourceObservation.externalKey.selector, sourceObservation.externalKey, normalizedObservation.fields.name.selector.path, normalizedObservation.fields.setId.selector.path, normalizedObservation.fields.setName.selector.path, normalizedObservation.fields.ygojsonId.selector.path, normalizedObservation.hashMaterial.0.selector.fields.id.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path: Required provider field 'set.id' was not present. Required provider field 'set.id' was not present. Template selector could not resolve value(s): setId. Provider mapping value must resolve to a non-empty string. Required provider field 'set.id' was not present. Template selector could not resolve value(s): externalValue. Provider mapping value must resolve to a non-empty string. Required provider field 'set.name.en' was not present. Required provider field 'set.id' was not present. Required provider field 'set.name.en' was not present. Required provider field 'set.id' was not present. Required provider field 'set.id' was not present. Required provider field 'set.name.en' was not present.",
  "ld-file-page=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "ld-file-page-says=set:11111111-1111-4111-8111-111111111111 failed 0 YGOJSON set '11111111-1111-4111-8111-111111111111' cannot be read.",
  "ld-file-null=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "ld-file-null-says=set:11111111-1111-4111-8111-111111111111 failed 0 YGOJSON set '11111111-1111-4111-8111-111111111111' cannot be read.",
  "ld-page=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "ld-page-says=set:SDY failed 0 YGOPRODeck sent something that cannot be read.",
  "ld-null=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "ld-null-says=set:SDY failed 0 YGOPRODeck sent something that cannot be read.",
  "ld-null-card=ran 1 1 1 0 | processed 1 | recorded 1 | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 imported 1 observed 1 requested 1",
  "ld-null-card-says=set:SDY failed 0 YGOPRODeck sent something that cannot be read.",
  "ld-list-object=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "ld-list-object-says=set:SDY failed 0 YGOPRODeck sent something that cannot be read.",
  "ld-elsewhere=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "ld-elsewhere-says=set:SDY failed 0 YGOPRODeck is not asked at an address of its own.",
  "na-cards=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 4; recorded 34; source-payload-chunk-recorded 2 | asked 1",
  "na-cards-says=completed attempt 1 completed 1/1 imported 1 observed 34 requested 1 | set:1 imported 34",
  "na-cards-again=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 34; refreshed 34; source-payload-chunk-recorded 4 | asked 1",
  "na-cards-again-says=completed attempt 1 completed 1/1 imported 1 observed 34 requested 1 | set:1 imported 34",
  "na-set=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 35; refreshed 34; source-payload-chunk-recorded 4 | asked 1",
  "na-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "na-set-again=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 35; refreshed 35; source-payload-chunk-recorded 4 | asked 1",
  "na-set-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "na-set-small=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 36; refreshed 35; source-payload-chunk-recorded 4 | asked 1",
  "na-set-small-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:p1 imported 1",
  "na-by-code-alone=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 36; refreshed 36; source-payload-chunk-recorded 4 | asked 1",
  "na-by-code-alone-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "na-by-name=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 36; refreshed 36; source-payload-chunk-recorded 4 | asked 0",
  "na-by-name-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:The First Chapter failed 0 'The First Chapter' is a set name, not a Lorcast set code. Accept the set that provider discovery found, or enter its code.",
  "na-odd-code=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 36; refreshed 36; source-payload-chunk-recorded 4 | asked 1",
  "na-odd-code-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:a/b c'd failed 0 Lorcast request failed with HTTP 404.",
  "na-cards-changed=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 37; refreshed 36; source-payload-chunk-recorded 4 | asked 1",
  "na-cards-changed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "na-set-changed=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 8; recorded 38; refreshed 36; source-payload-chunk-recorded 4 | asked 1",
  "na-set-changed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "nb-run=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 4; recorded 9; source-payload-chunk-recorded 2 | asked 1",
  "nb-run-says=completed attempt 1 completed 1/1 imported 1 observed 9 requested 1 | set:1 imported 9 9 of 9 imported products got no merge candidate: 9 match no accepted scope mapping.",
  "nb-run-again=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 4; recorded 9; source-payload-chunk-recorded 2 | asked 1",
  "nb-run-again-says=completed attempt 1 completed 1/1 imported 1 observed 9 requested 1 | set:1 imported 9 9 of 9 imported products got no merge candidate: 9 match no accepted scope mapping.",
  "nc-not-found=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast request failed with HTTP 404.",
  "nc-busy=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast request failed with HTTP 429.",
  "nc-hung-up=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 fetch failed",
  "nc-cut-short=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-cut-short-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 terminated",
  "nc-empty=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-empty-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:1 skipped 0 No provider payloads found for The First Chapter.",
  "nc-idless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "nc-idless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast card payload did not include id.",
  "nc-nameless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "nc-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast card payload did not include a name.",
  "nc-numberless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-numberless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast card payload did not include collector_number.",
  "nc-setless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-setless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast set payload did not include code.",
  "nc-set-nameless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-set-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast set payload did not include name.",
  "nc-null-card=ran 1 1 1 0 | processed 1 | recorded 1 | asked 1",
  "nc-null-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast card payload did not include id.",
  "nc-a-number=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-a-number-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast card payload did not include id.",
  "nc-codeless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-codeless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast set payload did not include code.",
  "nc-untitled=ran 1 1 1 0 | processed 1 |  | asked 1",
  "nc-untitled-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 Lorcast set payload did not include name.",
  "nc-one-card=ran 1 1 1 0 | processed 1 |  | asked 0",
  "nc-one-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:crd_1 failed 0 Lorcast import planning requires setCode.",
  "oa-cards=ran 1 1 1 0 | processed 1 | recorded 37 | asked 1",
  "oa-cards-says=completed attempt 1 completed 1/1 imported 1 observed 37 requested 1 | set:1 imported 37",
  "oa-cards-again=ran 1 1 1 0 | processed 1 | recorded 37; refreshed 37 | asked 1",
  "oa-cards-again-says=completed attempt 1 completed 1/1 imported 1 observed 37 requested 1 | set:1 imported 37",
  "oa-set=ran 1 1 1 0 | processed 1 | recorded 38; refreshed 37 | asked 1",
  "oa-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "oa-set-again=ran 1 1 1 0 | processed 1 | recorded 38; refreshed 38 | asked 1",
  "oa-set-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "oa-quest=ran 1 1 1 0 | processed 1 | recorded 39; refreshed 38 | asked 1",
  "oa-quest-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:q1 imported 1",
  "oa-quest-cards=ran 1 1 1 0 | processed 1 | recorded 39; refreshed 38 | asked 1",
  "oa-quest-cards-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:Q1 skipped 0 No provider payloads found for The First Chapter.",
  "oa-promos=ran 1 1 1 0 | processed 1 | recorded 42; refreshed 38 | asked 1",
  "oa-promos-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:p1 imported 3",
  "oa-promo-set=ran 1 1 1 0 | processed 1 | recorded 43; refreshed 38 | asked 1",
  "oa-promo-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:P1 imported 1",
  "oa-by-name=ran 1 1 1 0 | processed 1 | recorded 43; refreshed 38 | asked 1",
  "oa-by-name-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:The First Chapter failed 0 LorcanaJSON allCards.json did not include promo grouping 'THE FIRST CHAPTER'.",
  "oa-cards-changed=ran 1 1 1 0 | processed 1 | recorded 47; refreshed 38 | asked 1",
  "oa-cards-changed-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:1 imported 4",
  "oa-set-changed=ran 1 1 1 0 | processed 1 | recorded 48; refreshed 38 | asked 1",
  "oa-set-changed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "oa-set-bare=ran 1 1 1 0 | processed 1 | recorded 49; refreshed 38 | asked 1",
  "oa-set-bare-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:1 imported 1",
  "oa-no-cards=ran 1 1 1 0 | processed 1 | recorded 49; refreshed 38 | asked 1",
  "oa-no-cards-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:1 skipped 0 No provider payloads found for The First Chapter.",
  "ob-run=ran 1 1 1 0 | processed 1 | recorded 13 | asked 1",
  "ob-run-says=completed attempt 1 completed 1/1 imported 1 observed 13 requested 1 | set:1 imported 13",
  "ob-run-again=ran 1 1 1 0 | processed 1 | recorded 13 | asked 1",
  "ob-run-again-says=completed attempt 1 completed 1/1 imported 1 observed 13 requested 1 | set:1 imported 13",
  "oc-not-found=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON request failed with HTTP 404.",
  "oc-busy=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON request failed with HTTP 503.",
  "oc-hung-up=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 fetch failed",
  "oc-cut-short=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-cut-short-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 terminated",
  "oc-nameless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON set payload did not include a name.",
  "oc-card-idless=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "oc-card-idless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON card payload did not include id.",
  "oc-card-nameless=ran 1 1 1 0 | processed 1 | recorded 2 | asked 1",
  "oc-card-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON card payload did not include a name.",
  "oc-card-numberless=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-card-numberless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON card payload did not include a number.",
  "oc-a-number=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-a-number-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:1 failed 0 LorcanaJSON card payload did not include id.",
  "oc-promo-collides=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-promo-collides-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:P1 failed 0 LorcanaJSON promo grouping 'P1' collides with a set code.",
  "oc-promo-setless=ran 1 1 1 0 | processed 1 | recorded 3 | asked 1",
  "oc-promo-setless-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:P1 imported 3",
  "oc-promo-none=ran 1 1 1 0 | processed 1 |  | asked 1",
  "oc-promo-none-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:P1 failed 0 LorcanaJSON allCards.json did not include promo grouping 'P1'.",
  "od-cast-page=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-cast-page-says=set:1 failed 0 Lorcast set '1' cannot be read.",
  "od-cast-null=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-cast-null-says=set:1 failed 0 Lorcast set '1' cannot be read.",
  "od-cast-object=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 requested 1 skipped 1",
  "od-cast-object-says=set:1 failed 0 Lorcast set '1' cannot be read.",
  "od-cast-set-null=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-cast-set-null-says=set:1 failed 0 Lorcast set '1' cannot be read.",
  "od-page=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-page-says=set:1 failed 0 LorcanaJSON set '1' cannot be read.",
  "od-null=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-null-says=set:1 failed 0 LorcanaJSON set '1' cannot be read.",
  "od-null-card=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-null-card-says=set:1 failed 0 LorcanaJSON set '1' cannot be read.",
  "od-cards-object=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-cards-object-says=set:1 failed 0 LorcanaJSON set '1' cannot be read.",
  "od-foils-number=ran 1 1 1 0 | processed 1 | recorded 2 | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-foils-number-says=set:1 failed 0 LorcanaJSON card payload cannot be read.",
  "od-null-set=ran 1 1 1 0 | processed 1 |  | completed attempt 1 completed 1/1 failed 1 requested 1 | completed attempt 1 completed 1/1 failed 1 requested 1",
  "od-null-set-says=set:P1 failed 0 LorcanaJSON set 'P1' cannot be read.",
  "sa-cards=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 3; recorded 36; source-payload-chunk-recorded 3 | asked 3",
  "sa-cards-says=completed attempt 1 completed 1/1 imported 1 observed 36 requested 1 | set:OP01 imported 36",
  "sa-cards-keeps=1 checks; cards OP01 34 34 20",
  "sa-cards-again=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 6; recorded 36; refreshed 36; source-payload-chunk-recorded 6 | asked 3",
  "sa-cards-again-says=completed attempt 1 completed 1/1 imported 1 observed 36 requested 1 | set:OP01 imported 36",
  "sa-cards-again-keeps=2 checks; cards OP01 34 34 20",
  "sa-cards-changed=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 9; recorded 50; refreshed 58; source-payload-chunk-recorded 9 | asked 2",
  "sa-cards-changed-says=completed attempt 1 completed 1/1 imported 1 observed 36 requested 1 | set:OP01 imported 36",
  "sa-cards-changed-keeps=3 checks; cards OP01 34 34 250",
  "sa-cards-uncounted=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 9; recorded 51; refreshed 60; source-payload-chunk-recorded 9 | asked 2",
  "sa-cards-uncounted-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | set:OP01 imported 3",
  "sa-cards-uncounted-keeps=4 checks; cards OP01 3",
  "sa-by-card-id=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 9; recorded 51; refreshed 60; source-payload-chunk-recorded 9 | asked 0",
  "sa-by-card-id-says=failed attempt 1 failed 0/0 Provider 'scrydex' integration unit 'scrydex:one-piece:single-card:source-observation-import' import requires a set code or card id. | ",
  "sa-by-card-id-keeps=4 checks; cards OP01 3",
  "sa-product=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 9; recorded 51; refreshed 61; source-payload-chunk-recorded 9 | asked 2",
  "sa-product-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | card:OP01-001 imported 1",
  "sa-product-keeps=5 checks; cards OP01 3",
  "sa-product-in-data=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 9; recorded 51; refreshed 61; source-payload-chunk-recorded 9 | asked 2",
  "sa-product-in-data-says=completed attempt 1 completed 1/1 failed 1 requested 1 | card:OP01-001 failed 0 Catalog provider 'scrydex' source observation normalization failed at normalizedObservation.fields.name.selector.path, normalizedObservation.fields.setId.selector.path, normalizedObservation.fields.setName.selector.path, normalizedObservation.fields.cardNumber.selector, normalizedObservation.fields.expansionName.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.collectorNumber.selector, normalizedObservation.fields.mergeIdentity.selector.fields.printedProductName.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path, normalizedObservation.hashMaterial.0.selector.fields.setId.selector.path, normalizedObservation.hashMaterial.0.selector.fields.setName.selector.path, normalizedObservation.hashMaterial.0.selector.fields.cardNumber.selector, normalizedObservation.fields.name, normalizedObservation.fields.cardNumber, normalizedObservation.fields.setId, normalizedObservation.fields.setName: Required provider field 'card.name' was not present. Required provider field 'card.expansion.id' was not present. Required provider field 'card.expansion.name' was not present. Required coalesce selector did not resolve any provider field. Required provider field 'card.expansion.name' was not present. Required coalesce selector did not resolve any provider field. Required provider field 'card.name' was not present. Required provider field 'card.name' was not present. Required provider field 'card.expansion.id' was not present. Required provider field 'card.expansion.name' was not present. Required coalesce selector did not resolve any provider field. Normalized observation field 'name' must resolve to a non-empty string. Normalized observation field 'cardNumber' must resolve to a non-empty string. Normalized observation field 'setId' must resolve to a non-empty string. Normalized observation field 'setName' must resolve to a non-empty string.",
  "sa-product-in-data-keeps=6 checks; cards OP01 3",
  "sb-set=ran 1 1 1 0 | processed 1 | recorded 1 | asked 2",
  "sb-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:OP01 imported 1",
  "sb-set-keeps=1 checks; nothing listed",
  "sb-set-again=ran 1 1 1 0 | processed 1 | recorded 1; refreshed 1 | asked 2",
  "sb-set-again-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:OP01 imported 1",
  "sb-set-again-keeps=2 checks; nothing listed",
  "sb-set-listed=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 1 | asked 4",
  "sb-set-listed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:romance dawn imported 1",
  "sb-set-listed-keeps=3 checks; nothing listed",
  "sb-set-nameless=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 2 | asked 4",
  "sb-set-nameless-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:OP01 imported 1",
  "sb-set-nameless-keeps=4 checks; nothing listed",
  "sb-set-unknown=ran 1 1 1 0 | processed 1 | recorded 2; refreshed 2 | asked 3",
  "sb-set-unknown-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex request failed with HTTP 404; provider response body is redacted.",
  "sb-set-unknown-keeps=5 checks; nothing listed",
  "sc-sealed=ran 1 1 1 0 | processed 1 | recorded 4 | asked 3",
  "sc-sealed-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:OP01 imported 4",
  "sc-sealed-keeps=1 checks; sealed-products OP01 4 4 3",
  "sc-sealed-again=ran 1 1 1 0 | processed 1 | recorded 4; refreshed 4 | asked 3",
  "sc-sealed-again-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:OP01 imported 4",
  "sc-sealed-again-keeps=2 checks; sealed-products OP01 4 4 3",
  "sc-sealed-listed=ran 1 1 1 0 | processed 1 | recorded 4; refreshed 5 | asked 5",
  "sc-sealed-listed-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:Romance Dawn imported 1",
  "sc-sealed-listed-keeps=3 checks; sealed-products OP01 4 4 3, sealed-products Romance Dawn 1",
  "sc-sealed-none=ran 1 1 1 0 | processed 1 | recorded 4; refreshed 5 | asked 4",
  "sc-sealed-none-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:OP01 skipped 0 No provider payloads found for Romance Dawn.",
  "sc-sealed-none-keeps=4 checks; sealed-products OP01 0, sealed-products Romance Dawn 1",
  "sc-sealed-unknown=ran 1 1 1 0 | processed 1 | recorded 4; refreshed 5 | asked 4",
  "sc-sealed-unknown-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP77 failed 0 Scrydex request failed with HTTP 404; provider response body is redacted.",
  "sc-sealed-unknown-keeps=5 checks; sealed-products OP01 0, sealed-products Romance Dawn 1",
  "sc-by-sealed-id=ran 1 1 1 0 | processed 1 | recorded 4; refreshed 5 | asked 0",
  "sc-by-sealed-id-says=failed attempt 1 failed 0/0 Provider 'scrydex' integration unit 'scrydex:one-piece:sealed-product:source-observation-import' import requires a set code or card id. | ",
  "sc-by-sealed-id-keeps=5 checks; sealed-products OP01 0, sealed-products Romance Dawn 1",
  "sc-product=ran 1 1 1 0 | processed 1 | recorded 4; refreshed 5 | asked 1",
  "sc-product-says=completed attempt 1 completed 1/1 failed 1 requested 1 | product:b1 failed 0 Scrydex One Piece sealed-product import planning requires expansionId or sealedProductId.",
  "sc-product-keeps=6 checks; sealed-products OP01 0, sealed-products Romance Dawn 1",
  "sd-cards=ran 1 1 1 0 | processed 1 | recorded 6 | asked 3",
  "sd-cards-says=completed attempt 1 completed 1/1 imported 1 observed 6 requested 1 | set:TFC imported 6",
  "sd-cards-keeps=1 checks; cards TFC 6 6 4",
  "sd-cards-again=ran 1 1 1 0 | processed 1 | recorded 6; refreshed 6 | asked 3",
  "sd-cards-again-says=completed attempt 1 completed 1/1 imported 1 observed 6 requested 1 | set:TFC imported 6",
  "sd-cards-again-keeps=2 checks; cards TFC 6 6 4",
  "sd-cards-german=ran 1 1 1 0 | processed 1 | recorded 6; refreshed 11 | asked 3",
  "sd-cards-german-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:TFC failed 0 Catalog provider 'scrydex' source observation normalization failed at normalizedObservation.languageCode: Locale codes must be valid BCP 47 language tags.",
  "sd-cards-german-keeps=3 checks; cards TFC 6 6 4",
  "sd-set=ran 1 1 1 0 | processed 1 | recorded 7; refreshed 11 | asked 2",
  "sd-set-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | set:TFC imported 1",
  "sd-set-keeps=4 checks; cards TFC 6 6 4",
  "se-run=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 3; recorded 11; source-payload-chunk-recorded 3 | asked 2",
  "se-run-says=completed attempt 1 completed 1/1 imported 1 observed 11 requested 1 | set:OP01 imported 11 1 of 11 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "se-run-keeps=1 checks; cards OP01 9 9 250",
  "se-run-again=ran 1 1 1 0 | processed 1 | normalized-evidence-chunk-recorded 3; recorded 11; source-payload-chunk-recorded 3 | asked 2",
  "se-run-again-says=completed attempt 1 completed 1/1 imported 1 observed 11 requested 1 | set:OP01 imported 11 1 of 11 imported products got no merge candidate: 1 matches no accepted scope mapping.",
  "se-run-again-keeps=2 checks; cards OP01 9 9 250",
  "sf-no-key=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-no-key-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex rejected the redacted API credentials with HTTP 401.",
  "sf-no-key-keeps=1 checks; nothing listed",
  "sf-no-credits=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-no-credits-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex reported credit exhaustion or payment-required state; provider details are redacted.",
  "sf-no-credits-keeps=1 checks; nothing listed",
  "sf-denied=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-denied-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex denied access with HTTP 403; verify redacted team, key, and plan readiness.",
  "sf-denied-keeps=1 checks; nothing listed",
  "sf-not-found=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-not-found-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex request failed with HTTP 404; provider response body is redacted.",
  "sf-not-found-keeps=1 checks; nothing listed",
  "sf-credits-in-words=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-credits-in-words-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex reported credit exhaustion or payment-required state; provider details are redacted.",
  "sf-credits-in-words-keeps=1 checks; nothing listed",
  "sf-busy=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-busy-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex rate-limited the request with HTTP 429.",
  "sf-busy-keeps=1 checks; nothing listed",
  "sf-broken=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-broken-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex provider appears degraded with HTTP 503.",
  "sf-broken-keeps=1 checks; nothing listed",
  "sf-moved=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-moved-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex request failed with HTTP 302; provider response body is redacted.",
  "sf-moved-keeps=1 checks; nothing listed",
  "sf-empty=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-empty-says=completed attempt 1 completed 1/1 requested 1 skipped 1 | set:OP01 skipped 0 No provider payloads found for Romance Dawn.",
  "sf-empty-keeps=1 checks; cards OP01 0 0 250",
  "sf-idless=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-idless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex One Piece card option is missing id.",
  "sf-idless-keeps=1 checks; nothing listed",
  "sf-nameless=ran 1 1 1 0 | processed 1 | recorded 1 | asked 2",
  "sf-nameless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Catalog provider 'scrydex' source observation normalization failed at normalizedObservation.fields.name.selector.path, normalizedObservation.fields.mergeIdentity.selector.fields.printedProductName.selector.path, normalizedObservation.hashMaterial.0.selector.fields.name.selector.path, normalizedObservation.fields.name: Required provider field 'card.name' was not present. Required provider field 'card.name' was not present. Required provider field 'card.name' was not present. Normalized observation field 'name' must resolve to a non-empty string.",
  "sf-nameless-keeps=1 checks; cards OP01 2 2 250",
  "sf-second-page=ran 1 1 1 0 | processed 1 |  | asked 3",
  "sf-second-page-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex provider appears degraded with HTTP 500.",
  "sf-second-page-keeps=1 checks; nothing listed",
  "sf-other-total=ran 1 1 1 0 | processed 1 |  | asked 3",
  "sf-other-total-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex pagination metadata is inconsistent or incomplete.",
  "sf-other-total-keeps=1 checks; nothing listed",
  "sf-fewer-than-said=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-fewer-than-said-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex pagination metadata is inconsistent or incomplete.",
  "sf-fewer-than-said-keeps=1 checks; nothing listed",
  "sf-elsewhere=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sf-elsewhere-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex gave an address for the next page that is not its own.",
  "sf-elsewhere-keeps=1 checks; nothing listed",
  "sf-a-next-page=ran 1 1 1 0 | processed 1 | recorded 2 | asked 3",
  "sf-a-next-page-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sf-a-next-page-keeps=1 checks; cards OP01 2",
  "sf-endless=ran 1 1 1 0 | processed 1 |  | asked 21",
  "sf-endless-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex has more pages than were planned. It was asked 20 times and is not asked again.",
  "sf-endless-keeps=1 checks; nothing listed",
  "sf-ever-next=ran 1 1 1 0 | processed 1 |  | asked 21",
  "sf-ever-next-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex has more pages than were planned. It was asked 20 times and is not asked again.",
  "sf-ever-next-keeps=1 checks; nothing listed",
  "sf-back-again=ran 1 1 1 0 | processed 1 |  | asked 4",
  "sf-back-again-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex gave an address for the next page that was already asked for.",
  "sf-back-again-keeps=1 checks; nothing listed",
  "sg-spent=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "sg-spent-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sg-spent-keeps=1 checks; cards OP01 2 2 250",
  "sg-over=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "sg-over-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sg-over-keeps=1 checks; cards OP01 2 2 250",
  "sg-unreadable=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "sg-unreadable-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sg-unreadable-keeps=1 checks; cards OP01 2 2 250",
  "sg-refused=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "sg-refused-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sg-refused-keeps=1 checks; cards OP01 2 2 250",
  "sg-broken=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "sg-broken-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sg-broken-keeps=1 checks; cards OP01 2 2 250",
  "sg-page=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "sg-page-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | set:OP01 imported 2",
  "sg-page-keeps=1 checks; cards OP01 2 2 250",
  "sg-no-key=ran 1 1 1 0 | processed 1 |  | asked 0",
  "sg-no-key-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Shared Scrydex credentials are required for Scrydex provider transport.",
  "sg-no-key-keeps=1 checks; nothing listed",
  "sg-no-team=ran 1 1 1 0 | processed 1 |  | asked 0",
  "sg-no-team-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Shared Scrydex credentials are required for Scrydex provider transport.",
  "sg-no-team-keeps=1 checks; nothing listed",
  "sh-page=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 Scrydex sent an answer that is no JSON.",
  "sh-hung-up=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 fetch failed",
  "si-turns=ran 1 1 1 0; ran 1 1 1 0 | asked 2 | completed attempt 2 completed 1/1 imported 1 observed 60 requested 1 | recorded 60",
  "si-turns-keeps=1 checks; cards OP01 60 60 250",
  "si-slow=ran 1 1 1 0; ran 1 1 1 0 | https://api.scrydex.com/account/v1/usage, page 1, page 2, page 3 | completed attempt 2 completed 1/1 imported 1 observed 6 requested 1 | recorded 6",
  "si-slow-keeps=1 checks; cards OP01 6 6 2",
  "si-database-failed=ran 1 0 0 1; ran 1 1 1 0 | https://api.scrydex.com/account/v1/usage, page 1, page 2, page 3 | completed attempt 2 completed 1/1 imported 1 observed 6 requested 1 | recorded 6",
  "si-database-failed-keeps=1 checks; cards OP01 6 6 2",
  "si-others-between=ran 1 1 1 0; ran 2 2 2 0; ran 1 1 1 0 | https://api.scrydex.com/account/v1/usage, page 1, https://api.scryfall.com/cards/search?q=set%3Atsp&unique=prints, https://api.scrydex.com/account/v1/usage, https://api.scrydex.com/lorcana/v1/expansions/TFC, page 2, page 3 | completed attempt 2 completed 1/1 imported 1 observed 6 requested 1 | recorded 7",
  "si-others-between-too=completed attempt 1 completed 1/1 failed 1 requested 1",
  "si-others-between-too=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1",
  "si-others-between-keeps=2 checks; cards OP01 6 6 2",
  "sj-running=ran 1 1 1 0 | processed 1 | recorded 4 | asked 3",
  "sj-running-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:OP01 imported 4 4 of 4 imported products got no merge candidate: 4 match no accepted scope mapping.",
  "sj-running-keeps=1 checks; cards OP01 4 4 2",
  "sj-cancelled=ran 1 1 1 0 | processed 1 |  | asked 1",
  "sj-cancelled-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 The batch of this import was cancelled.",
  "sj-cancelled-keeps=1 checks; nothing listed",
  "sj-cancelled-between-pages=ran 1 1 1 0 | processed 1 |  | asked 2",
  "sj-cancelled-between-pages-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 The batch of this import was cancelled.",
  "sj-cancelled-between-pages-keeps=1 checks; nothing listed",
  "sj-cancelled-and-linked=ran 1 1 1 0 | processed 1 |  | asked 1",
  "sj-cancelled-and-linked-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 The batch of this import was cancelled.",
  "sj-cancelled-and-linked-keeps=1 checks; nothing listed",
  "sj-cancelled-before-the-run=ran 1 1 1 0 | processed 1 |  | asked 1",
  "sj-cancelled-before-the-run-says=completed attempt 1 completed 1/1 failed 1 requested 1 | set:OP01 failed 0 The batch of this import was cancelled.",
  "sj-cancelled-before-the-run-keeps=1 checks; nothing listed",
  "sj-cancelled-without-it=ran 1 1 1 0 | processed 1 | recorded 4 | asked 3",
  "sj-cancelled-without-it-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | set:OP01 imported 4 4 of 4 imported products got no merge candidate: 4 match no accepted scope mapping.",
  "sj-cancelled-without-it-keeps=1 checks; cards OP01 4 4 2",
  "u-base1=ran 1 1 1 0 | processed 1 | recorded 13 | asked 6",
  "u-base1-says=completed attempt 1 completed 1/1 imported 1 observed 13 requested 1 | base1 imported 13",
  "u-base1-references=16",
  "u-xy4=ran 1 1 1 0 | processed 1 | recorded 43; source-payload-chunk-recorded 6 | asked 18",
  "u-xy4-says=completed attempt 1 completed 1/1 imported 1 observed 30 requested 1 | xy4 imported 30",
  "u-xy4-references=18",
  "u-smp=ran 1 1 1 0 | processed 1 | recorded 45; source-payload-chunk-recorded 6 | asked 3",
  "u-smp-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | smp imported 2",
  "u-smp-references=20",
  "u-swsh12.5gg=ran 1 1 1 0 | processed 1 | recorded 51; source-payload-chunk-recorded 6 | asked 6",
  "u-swsh12.5gg-says=completed attempt 1 completed 1/1 imported 1 observed 6 requested 1 | swsh12.5gg imported 6",
  "u-swsh12.5gg-references=22",
  "u-ex7=ran 1 1 1 0 | processed 1 | recorded 55; source-payload-chunk-recorded 6 | asked 3",
  "u-ex7-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | ex7 imported 4",
  "u-ex7-references=24",
  "u-swsh1=ran 1 1 1 0 | processed 1 | recorded 57; source-payload-chunk-recorded 6 | asked 2",
  "u-swsh1-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | swsh1 imported 2",
  "u-swsh1-references=26",
  "u-lc=ran 1 1 1 0 | processed 1 | recorded 61; source-payload-chunk-recorded 6 | asked 3",
  "u-lc-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | lc imported 4",
  "u-lc-references=28",
  "u-me02.5=ran 1 1 1 0 | processed 1 | recorded 73; source-payload-chunk-recorded 6 | asked 4",
  "u-me02.5-says=completed attempt 1 completed 1/1 imported 1 observed 12 requested 1 | me02.5 imported 12",
  "u-me02.5-references=30",
  "u-ex13=ran 1 1 1 0 | processed 1 | recorded 77; source-payload-chunk-recorded 6 | asked 3",
  "u-ex13-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | ex13 imported 4",
  "u-ex13-references=32",
  "u-again=ran 1 1 1 0 | processed 1 | recorded 77; refreshed 4; source-payload-chunk-recorded 6 | asked 3",
  "u-again-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | ex13 imported 4",
  "u-again-references=32",
  "u-shown=ran 1 1 1 0 | processed 1 | recorded 77; refreshed 8; source-payload-chunk-recorded 6 | asked 3",
  "u-shown-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | EX13 imported 4",
  "u-shown-references=32",
  "u-changed=ran 1 1 1 0 | processed 1 | recorded 81; refreshed 8; source-payload-chunk-recorded 6 | asked 3",
  "u-changed-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | ex13 imported 4",
  "u-changed-references=32",
  "u-SV2a=ran 1 1 1 0 | processed 1 | recorded 26 | asked 11",
  "u-SV2a-says=completed attempt 1 completed 1/1 imported 1 observed 26 requested 1 | SV2a imported 26",
  "u-SV2a-references=16",
  "u-SV2a-rarities=1 Rare, 10 Rare, 10 Rare, 1 Rare, 1 Rare, 2 Rare, 2 Rare, 2 Rare, 2 Rare, 3 Rare, 3 Rare, 3 Rare, 4 Rare, 4 Rare, 4 Rare, 4 Rare, 5 Rare, 5 Rare, 5 Rare, 6 Rare, 6 Rare, 7 Rare, 8 Rare, 9 Rare, 9 Rare, 9 Rare",
  "u-SV7=ran 1 1 1 0 | processed 1 | recorded 36 | asked 11",
  "u-SV7-says=completed attempt 1 completed 1/1 imported 1 observed 10 requested 1 | SV7 imported 10",
  "u-SV7-references=18",
  "u-SV7-rarities=48 No rarity mark, 10 missing, 207 missing, 146a missing, 9 missing, 10 missing, 94 missing, 96 missing, 95 No rarity mark, 0 missing",
  "u-svp=ran 1 1 1 0 | processed 1 | recorded 38 | asked 3",
  "u-svp-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | svp imported 2",
  "u-svp-references=20",
  "u-svp-rarities=48 Promo, 207 Promo",
  "v-no-set=ran 1 1 1 0 | processed 1 |  | asked 1",
  "v-no-set-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/sets/sv1.",
  "v-no-set-references=0",
  "v-no-card=ran 1 1 1 0 | processed 1 |  | asked 4",
  "v-no-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/cards/sv1-3.",
  "v-no-card-references=0",
  "v-busy-card=ran 1 1 1 0 | processed 1 |  | asked 3",
  "v-busy-card-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex request failed with 500 for https://api.tcgdex.net/v2/en/cards/sv1-2.",
  "v-busy-card-references=0",
  "v-hung-up=ran 1 1 1 0 | processed 1 |  | asked 7",
  "v-hung-up-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 fetch failed",
  "v-hung-up-references=0",
  "v-empty=ran 1 1 1 0 | processed 1 |  | asked 1",
  "v-empty-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex lists no cards for Set sv1.",
  "v-empty-references=0",
  "v-no-list=ran 1 1 1 0 | processed 1 |  | asked 1",
  "v-no-list-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex lists no cards for Set sv1.",
  "v-no-list-references=0",
  "v-fewer=ran 1 1 1 0 | processed 1 | recorded 2 | asked 3",
  "v-fewer-says=completed attempt 1 completed 1/1 failed 1 observed 2 requested 1 | sv1 failed 2 TCGdex lists 2 of the 3 cards of Set sv1.",
  "v-fewer-references=16",
  "v-more=ran 1 1 1 0 | processed 1 | recorded 2 | asked 3",
  "v-more-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | sv1 imported 2",
  "v-more-references=16",
  "v-unnamed=ran 1 1 1 0 | processed 1 |  | asked 3",
  "v-unnamed-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex reference hierarchy did not resolve target record 'expansion'.",
  "v-unnamed-references=14",
  "v-nameless=ran 1 1 1 0 | processed 1 | recorded 3 | asked 4",
  "v-nameless-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | sv1 imported 3",
  "v-nameless-references=16",
  "v-unnumbered=ran 1 1 1 0 | processed 1 |  | asked 2",
  "v-unnumbered-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex gives no collector number for 1 of the cards of Set sv1, so they were left out: sv1-1.",
  "v-unnumbered-references=0",
  "v-some-unnumbered=ran 1 1 1 0 | processed 1 | recorded 3 | asked 5",
  "v-some-unnumbered-says=completed attempt 1 completed 1/1 failed 1 observed 3 requested 1 | sv1 failed 3 TCGdex gives no collector number for 1 of the cards of Set sv1, so they were left out: sv1-3.",
  "v-some-unnumbered-references=16",
  "v-fewer-unnumbered=ran 1 1 1 0 | processed 1 | recorded 2 | asked 9",
  "v-fewer-unnumbered-says=completed attempt 1 completed 1/1 failed 1 observed 2 requested 1 | sv1 failed 2 TCGdex lists 8 of the 201 cards of Set sv1. TCGdex gives no collector number for 6 of the cards of Set sv1, so they were left out: sv1-3, sv1-4, sv1-5, sv1-6, sv1-7 and more.",
  "v-fewer-unnumbered-references=16",
  "v-odd-versions=ran 1 1 1 0 | processed 1 | recorded 7 | asked 8",
  "v-odd-versions-says=completed attempt 1 completed 1/1 imported 1 observed 7 requested 1 | sv1 imported 7",
  "v-odd-versions-references=16",
  "v-odd-date=ran 1 1 1 0 | processed 1 | recorded 1 | asked 2",
  "v-odd-date-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | sv1 imported 1",
  "v-odd-date-references=16",
  "v-odd-base2=ran 1 1 1 0 | processed 1 | recorded 1 | asked 2",
  "v-odd-base2-says=completed attempt 1 completed 1/1 imported 1 observed 1 requested 1 | base2 imported 1",
  "v-odd-base2-references=16",
  "v-odd-ex13=ran 1 1 1 0 | processed 1 | recorded 2 | asked 2",
  "v-odd-ex13-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | ex13 imported 2",
  "v-odd-ex13-references=16",
  "v-page=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex sent no set for https://api.tcgdex.net/v2/en/sets/sv1. | ",
  "v-nothing=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex sent no set for https://api.tcgdex.net/v2/en/sets/sv1. | ",
  "v-card-page=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex sent no card for https://api.tcgdex.net/v2/en/cards/sv1-2. | ",
  "v-null-version=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex sent no card for https://api.tcgdex.net/v2/en/cards/sv1-1. | ",
  "v-versions-number=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex sent no card for https://api.tcgdex.net/v2/en/cards/sv1-1. | ",
  "v-image-number=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex sent no card for https://api.tcgdex.net/v2/en/cards/sv1-1. | ",
  "v-cut-short=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 terminated | ",
  "v-led-away=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex request failed with 302 for https://api.tcgdex.net/v2/en/cards/sv1-2. | ",
  "v-late-english=ran 1 1 1 0 | completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | sv1 imported 2 | recorded 2",
  "v-late-english-names=official-equivalent Card sv1-2 tcgdex_ja_sv1_2",
  "v-refused-later=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 Source Observation facts hold a character that cannot be stored. | recorded 1",
  "v-refused-later-names=official-equivalent Card sv1-1 tcgdex_ja_sv1_1; set-equivalent Set sv1 tcgdex_ja_sv1_1",
  "v-late=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex was not read: its answers took longer than 40 seconds. | ",
  "v-late-card=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex was not read: its answers took longer than 40 seconds. | ",
  "v4-again=ran 1 1 1 0 | processed 1 | recorded 3 | asked 9",
  "v4-again-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | sv1 imported 3",
  "v4-again-references=16",
  "v4-still=ran 1 1 1 0 | processed 1 |  | asked 6",
  "v4-still-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex request failed with 503 for https://api.tcgdex.net/v2/en/cards/sv1-2.",
  "v4-still-references=0",
  "v4-too-long=ran 1 1 1 0 | processed 1 |  | asked 3",
  "v4-too-long-says=completed attempt 1 completed 1/1 failed 1 requested 1 | sv1 failed 0 TCGdex request failed with 503 for https://api.tcgdex.net/v2/en/cards/sv1-2.",
  "v4-too-long-references=0",
  "v4-turns=ran 1 1 1 0; ran 1 1 1 0; ran 1 1 1 0 | asked 8 | completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | recorded 3 | processed 1",
  "v4-stopped-worker=ran 1 1 1 0 | asked 1 | queued attempt 0 processing 0/1",
  "v4-stopped-job=ran 1 0 0 0 | asked 1 | failed attempt 1 processing 0/1 Stopped.",
  "v2-ja=ran 1 1 1 0 | processed 1 | recorded 10 | asked 21 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-ja-references=16",
  "v2-ja-names=official-equivalent Mew tcgdex_ja_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_ja_ex13_3; official-equivalent Someone tcgdex_ja_ex13_5; official-equivalent Trainer tcgdex_ja_ex13_4; series-equivalent EX tcgdex_ja_ex13_9; set-equivalent Dragon  Frontiers tcgdex_ja_ex13_9; species-name Mew tcgdex_ja_ex13_2_reverse_holo; species-name Mewtwo tcgdex_ja_ex13_3",
  "v2-id=ran 1 1 1 0 | processed 1 | recorded 20 | asked 21 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-id-references=18",
  "v2-id-names=official-equivalent Mew tcgdex_id_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_id_ex13_3; official-equivalent Someone tcgdex_id_ex13_5; official-equivalent Trainer tcgdex_id_ex13_4; series-equivalent EX tcgdex_id_ex13_9; set-equivalent Dragon  Frontiers tcgdex_id_ex13_9; species-name Mew tcgdex_id_ex13_2_reverse_holo; species-name Mewtwo tcgdex_id_ex13_3",
  "v2-zh-tw=ran 1 1 1 0 | processed 1 | recorded 30 | asked 21 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-zh-tw-references=20",
  "v2-zh-tw-names=official-equivalent Mew tcgdex_zh_tw_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_zh_tw_ex13_3; official-equivalent Someone tcgdex_zh_tw_ex13_5; official-equivalent Trainer tcgdex_zh_tw_ex13_4; series-equivalent EX tcgdex_zh_tw_ex13_9; set-equivalent Dragon  Frontiers tcgdex_zh_tw_ex13_9; species-name Mew tcgdex_zh_tw_ex13_2_reverse_holo; species-name Mewtwo tcgdex_zh_tw_ex13_3",
  "v2-only-cards=ran 1 1 1 0 | processed 1 | recorded 40 | asked 23 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-only-cards-references=22",
  "v2-only-cards-names=official-equivalent Mew tcgdex_fr_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_fr_ex13_3; official-equivalent Someone tcgdex_fr_ex13_5; official-equivalent Trainer tcgdex_fr_ex13_4; series-equivalent EX tcgdex_zh_tw_ex13_9; set-equivalent Dragon  Frontiers tcgdex_zh_tw_ex13_9; species-name Mew tcgdex_fr_ex13_2_reverse_holo; species-name Mewtwo tcgdex_fr_ex13_3",
  "v2-lost-once=ran 1 1 1 0 | processed 1 | recorded 50 | asked 23 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-lost-once-references=24",
  "v2-lost-once-names=official-equivalent Mew tcgdex_it_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_it_ex13_3; official-equivalent Someone tcgdex_it_ex13_5; official-equivalent Trainer tcgdex_it_ex13_4; series-equivalent EX tcgdex_it_ex13_9; set-equivalent Dragon  Frontiers tcgdex_it_ex13_9; species-name Mew tcgdex_it_ex13_2_reverse_holo; species-name Mewtwo tcgdex_it_ex13_3",
  "v2-none=ran 1 1 1 0 | processed 1 | recorded 52 | asked 6 | completed attempt 1 completed 1/1 imported 1 observed 2 requested 1",
  "v2-none-references=26",
  "v2-none-names=official-equivalent Mew tcgdex_it_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_it_ex13_3; official-equivalent Someone tcgdex_it_ex13_5; official-equivalent Trainer tcgdex_it_ex13_4; series-equivalent EX tcgdex_it_ex13_9; set-equivalent Dragon  Frontiers tcgdex_it_ex13_9; species-name Mew tcgdex_it_ex13_2_reverse_holo; species-name Mewtwo tcgdex_it_ex13_3",
  "v2-odd-SM12a-11=ran 1 1 1 0 | processed 1 | recorded 54 | asked 5 | completed attempt 1 completed 1/1 imported 1 observed 2 requested 1",
  "v2-odd-SM12a-11-references=30",
  "v2-odd-SM12a-11-names=official-equivalent Mew tcgdex_it_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_it_ex13_3; official-equivalent Someone tcgdex_it_ex13_5; official-equivalent Trainer tcgdex_it_ex13_4; series-equivalent EX tcgdex_it_ex13_9; set-equivalent Dragon  Frontiers tcgdex_it_ex13_9; species-name Mew tcgdex_it_ex13_2_reverse_holo; species-name Mewtwo tcgdex_it_ex13_3",
  "v2-odd-SM12a-13=ran 1 1 1 0 | processed 1 | recorded 56 | asked 5 | completed attempt 1 completed 1/1 imported 1 observed 2 requested 1",
  "v2-odd-SM12a-13-references=30",
  "v2-odd-SM12a-13-names=official-equivalent Mew tcgdex_it_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_it_ex13_3; official-equivalent Someone tcgdex_it_ex13_5; official-equivalent Trainer tcgdex_it_ex13_4; series-equivalent EX tcgdex_it_ex13_9; set-equivalent Dragon  Frontiers tcgdex_it_ex13_9; species-name Mew tcgdex_it_ex13_2_reverse_holo; species-name Mewtwo tcgdex_it_ex13_3",
  "v2-odd-SV8a-190=ran 1 1 1 0 | processed 1 | recorded 57 | asked 5 | completed attempt 1 completed 1/1 imported 1 observed 1 requested 1",
  "v2-odd-SV8a-190-references=32",
  "v2-odd-SV8a-190-names=official-equivalent Mew tcgdex_it_ex13_2_reverse_holo; official-equivalent Mewtwo tcgdex_it_ex13_3; official-equivalent Someone tcgdex_it_ex13_5; official-equivalent Trainer tcgdex_it_ex13_4; series-equivalent EX tcgdex_it_ex13_9; set-equivalent Dragon  Frontiers tcgdex_it_ex13_9; species-name Mew tcgdex_it_ex13_2_reverse_holo; species-name Mewtwo tcgdex_it_ex13_3",
  "v2-dp1-en=ran 1 1 1 0 | processed 1 | recorded 4 | asked 5",
  "v2-dp1-en-says=completed attempt 1 completed 1/1 imported 1 observed 4 requested 1 | dp1 imported 4",
  "v2-dp1-en-references=16",
  "v2-dp1-en-facts=119 Torchic Rare Standard Set, 120 Empoleon LV.X Rare Standard Set, 121 Infernape LV.X Rare Standard Set, 122 Torterra LV.X Rare Standard Set",
  "v2-dp1-fr=ran 1 1 1 0 | processed 1 | recorded 8 | asked 11 | completed attempt 1 completed 1/1 imported 1 observed 4 requested 1",
  "v2-dp1-fr-references=18",
  "v2-dp1-fr-names=",
  "v2-dp1-fr-facts=119 Torchic Rare Standard Set, 120 Empoleon Rare Standard Set, 121 Infernape Rare Standard Set, 122 Torterra LV.X Rare Standard Set",
  "v2-xy10-en=ran 1 1 1 0 | processed 1 | recorded 11 | asked 4",
  "v2-xy10-en-says=completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | xy10 imported 3",
  "v2-xy10-en-references=20",
  "v2-xy10-en-facts=111a Card xy10-1 Ultra Rare Standard Set, 111b Card xy10-2 Rare Standard Set, 111a Card xy10-right Ultra Rare Standard Set",
  "v2-SV8a-ja=ran 1 1 1 0 | processed 1 | recorded 21 | asked 23 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-SV8a-ja-references=22",
  "v2-SV8a-ja-names=",
  "v2-SV8a-ja-facts=188 Card SV8a-1 Ultra Rare Standard Set Foil, 100 Card SV8a-2 No rarity mark Standard Set Foil, 142 Card SV8a-3 ACE SPEC Rare Standard Set Foil, 190 Card SV8a-4 Ultra Rare Standard Set Foil, 189 Card SV8a-5 Ultra Rare Standard Set, 1 レシラムex No rarity mark Unclassified Variant - Unknown Finish, 187 Card SV8a-both ACE SPEC Rare Standard Set Foil, 152 Card SV8a-filled ACE SPEC Rare Standard Set Foil, 149 Card SV8a-foil ACE SPEC Rare Standard Set Foil, 188 Card SV8a-priced Ultra Rare Standard Set",
  "v2-SV8a-zh-tw=ran 1 1 1 0 | processed 1 | recorded 31 | asked 23 | completed attempt 1 completed 1/1 imported 1 observed 10 requested 1",
  "v2-SV8a-zh-tw-references=24",
  "v2-SV8a-zh-tw-names=",
  "v2-SV8a-zh-tw-facts=188 Card SV8a-1 Unclassified Variant - Unknown Finish, 100 Card SV8a-2 No rarity mark Standard Set, 142 Card SV8a-3 Unclassified Variant - Unknown Finish, 190 Card SV8a-4 Unclassified Variant - Unknown Finish, 189 Card SV8a-5 Standard Set, 1 レシラムex No rarity mark Unclassified Variant - Unknown Finish, 187 Card SV8a-both Unclassified Variant - Unknown Finish, 152 Card SV8a-filled Unclassified Variant - Unknown Finish, 149 Card SV8a-foil Standard Set Foil, 188 Card SV8a-priced Standard Set",
  "v2-MF-ja=ran 1 1 1 0 | processed 1 | recorded 42 | asked 23 | completed attempt 1 completed 1/1 imported 1 observed 11 requested 1",
  "v2-MF-ja-references=26",
  "v2-MF-ja-names=",
  "v2-MF-ja-facts=188 Card MF-1 Unclassified Variant - Unknown Finish, 100 Card MF-2 No rarity mark Standard Set, 142 Card MF-3 No rarity mark Standard Set, 190 Card MF-4 Unclassified Variant - Unknown Finish, 189 Card MF-5 Standard Set, 1 レシラムex No rarity mark Unclassified Variant - Unknown Finish, 187 Card MF-both No rarity mark Standard Set, 187 Card MF-both No rarity mark Parallel Set - Reverse Foil, 152 Card MF-filled No rarity mark Unclassified Variant - Unknown Finish, 149 Card MF-foil No rarity mark Standard Set Foil, 188 Card MF-priced Standard Set",
  "v2-SV-P-ja=ran 1 1 1 0 | processed 1 | recorded 44 | asked 7 | completed attempt 1 completed 1/1 imported 1 observed 2 requested 1",
  "v2-SV-P-ja-references=28",
  "v2-SV-P-ja-names=",
  "v2-SV-P-ja-facts=188 Card SV-P-1 Unclassified Variant - Unknown Finish, 100 Card SV-P-2 No rarity mark Unclassified Variant - Unknown Finish",
  "v2-S12a-ja=ran 1 1 1 0 | processed 1 | recorded 49 | asked 11 | completed attempt 1 completed 1/1 imported 1 observed 5 requested 1",
  "v2-S12a-ja-references=30",
  "v2-S12a-ja-names=",
  "v2-S12a-ja-facts=48 Card S12a-1 No rarity mark Standard Set Foil, 47 Card S12a-2 No rarity mark Standard Set, 52 Card S12a-both No rarity mark Standard Set Foil, 52 Card S12a-both No rarity mark Parallel Set - Reverse Foil, 49 Card S12a-priced No rarity mark Standard Set",
  "v2-SM12a-ja=ran 1 1 1 0 | processed 1 | recorded 61 | asked 17 | completed attempt 1 completed 1/1 imported 1 observed 12 requested 1",
  "v2-SM12a-ja-references=32",
  "v2-SM12a-ja-names=",
  "v2-SM12a-ja-facts=135 Card SM12a-1 No rarity mark Standard Set, 135 Card SM12a-1 No rarity mark Parallel Set - Reverse Foil, 6 Card SM12a-2 No rarity mark Standard Set Foil, 6 Card SM12a-2 No rarity mark Parallel Set - Reverse Foil, 11 Card SM12a-3 Rare Holo Standard Set Foil, 12 Card SM12a-4 No rarity mark Standard Set, 12 Card SM12a-4 No rarity mark Parallel Set - Reverse Foil, 21 Card SM12a-5 Rare Holo Standard Set Foil, 135 Card SM12a-none No rarity mark Standard Set, 135 Card SM12a-none No rarity mark Parallel Set - Reverse Foil, 14 Card SM12a-priced No rarity mark Standard Set Foil, 14 Card SM12a-priced No rarity mark Parallel Set - Reverse Foil",
  "v2-E1-ja=ran 1 1 1 0 | processed 1 | recorded 76 | asked 21 | completed attempt 1 completed 1/1 imported 1 observed 15 requested 1",
  "v2-E1-ja-references=34",
  "v2-E1-ja-names=",
  "v2-E1-ja-facts=1 Card E1-1 Common Standard Set, 1 Card E1-1 Common 1st Edition, 2 Card E1-2 Common Standard Set, 2 Card E1-2 Common 1st Edition, 3 Card E1-3 Common Standard Set, 3 Card E1-3 Common 1st Edition, 4 Card E1-4 Common Standard Set, 4 Card E1-4 Common 1st Edition, 5 Card E1-5 Common Standard Set, 5 Card E1-5 Common 1st Edition, 6 Card E1-6 Common Standard Set, 7 Card E1-7 Common Standard Set, 8 Card E1-8 Common Standard Set, 9 Card E1-9 Common Standard Set, 9 Card E1-9 Common 1st Edition",
  "v2-E1-again=ran 1 1 1 0 | processed 1 | recorded 76; refreshed 15 | asked 21 | completed attempt 1 completed 1/1 imported 1 observed 15 requested 1",
  "v2-E1-again-references=34",
  "v2-E1-again-names=",
  "v2-sve-en=ran 1 1 1 0 | processed 1 | recorded 5 | asked 5",
  "v2-sve-en-says=completed attempt 1 completed 1/1 imported 1 observed 5 requested 1 | sve imported 5",
  "v2-sve-en-references=16",
  "v2-sve-en-pictures=1 Grass Energy https://images.pokemontcg.io/sve/1_hires.png, 1 Grass Energy https://images.pokemontcg.io/sve/1_hires.png, 1 Fire Energy none, 1 Grass Energy none, 9 Grass Energy https://assets.tcgdex.net/en/any/sve-4",
  "v2-sve-fr=ran 1 1 1 0 | processed 1 | recorded 10 | asked 11 | completed attempt 1 completed 1/1 imported 1 observed 5 requested 1",
  "v2-sve-fr-references=18",
  "v2-sve-fr-names=",
  "v2-sve-fr-pictures=1 Grass Energy none, 1 Grass Energy none, 1 Fire Energy none, 1 Grass Energy none, 9 Grass Energy https://assets.tcgdex.net/en/any/sve-4",
  "v3-language=ran 1 1 1 0; ran 1 1 1 0; ran 1 1 1 0 | processed 1; processed 1; processed 1 | recorded 3 | asked 9",
  "v3-language-says=completed attempt 1 completed 3/3 failed 1 imported 2 observed 3 requested 3 | sv1 imported 2; sv9 failed 0 TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/sets/sv9.; sv2 imported 1",
  "v3-language-references=18",
  "v3-series=ran 1 1 1 0; ran 1 1 1 0; ran 1 1 1 0 | processed 1; processed 1; processed 1 | recorded 3; refreshed 3 | asked 9",
  "v3-series-says=completed attempt 1 completed 3/3 failed 1 imported 2 observed 3 requested 3 | sv1 imported 2; sv9 failed 0 TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/sets/sv9.; sv2 imported 1",
  "v3-series-references=18",
  "v3-ja=ran 1 1 1 0; ran 1 1 1 0 | processed 1; processed 1 | recorded 6; refreshed 3 | asked 14",
  "v3-ja-says=completed attempt 1 completed 2/2 imported 2 observed 3 requested 2 | sv1 imported 2; sv2 imported 1",
  "v3-ja-references=22",
  "v3-ja-names=official-equivalent Card sv1-1 tcgdex_ja_sv1_1; official-equivalent Card sv1-2 tcgdex_ja_sv1_2; official-equivalent Card sv2-1 tcgdex_ja_sv2_1; series-equivalent Sword & Shield tcgdex_ja_sv2_1; set-equivalent Set sv1 tcgdex_ja_sv1_2; set-equivalent Set sv2 tcgdex_ja_sv2_1",
  "v3-none=ran 1 1 1 0 | processed 1 |  | asked 1",
  "v3-none-says=completed attempt 1 completed 0/0 | ",
  "v3-none-references=0",
  "v3-not-there=ran 1 1 1 0 | processed 1 |  | asked 1",
  "v3-not-there-says=failed attempt 1 failed 0/0 TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/sets. | ",
  "v3-not-there-references=0",
  "v3-busy=ran 1 1 1 0 | processed 1 |  | asked 4",
  "v3-busy-says=failed attempt 1 failed 0/0 TCGdex option query failed with upstream HTTP 503. | ",
  "v3-busy-references=0",
  "v3-hung-up=ran 1 1 1 0 | processed 1 |  | asked 4",
  "v3-hung-up-says=failed attempt 1 failed 0/0 fetch failed | ",
  "v3-hung-up-references=0",
  "v3-busy-once=ran 1 1 1 0 | processed 1 | recorded 2 | asked 6",
  "v3-busy-once-says=completed attempt 1 completed 1/1 imported 1 observed 2 requested 1 | sv1 imported 2",
  "v3-busy-once-references=16",
  "v3-page=ran 1 1 1 0 | failed attempt 1 failed 0/0 TCGdex sent no sets for https://api.tcgdex.net/v2/en/sets. |  | ",
  "v3-no-set=ran 1 1 1 0 | failed attempt 1 failed 0/0 TCGdex sent no sets for https://api.tcgdex.net/v2/en/sets. |  | ",
  "v3-late=ran 1 1 1 0 | failed attempt 1 failed 0/0 TCGdex was not read: its list of sets took longer than 40 seconds. |  | ",
  "v3-begun-ends=ran 1 1 1 0 | processed 1 | recorded 1 | asked 3",
  "v3-begun-ends-says=completed attempt 1 completed 2/2 imported 2 observed 3 requested 2 | sv1 imported 2; sv2 imported 1",
  "v3-begun-ends-references=16",
  "v3-begun-stops=ran 1 1 1 0 | processed 1 |  | asked 1",
  "v3-begun-stops-says=failed attempt 1 failed 0/0 TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/sets. imported 1 observed 2 requested 2 | sv1 imported 2",
  "v3-begun-stops-references=0",
  "v2-turn=ran 1 1 1 0 | running attempt 1 processing 0/1",
  "v2-turn-has-names=true",
  "v2-next=ran 1 1 1 0 | completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | recorded 60 | processed 1",
  "v2-next-names=61",
  "w-run=ran 1 1 1 0 | processed 1 | recorded 30; source-payload-chunk-recorded 6 | asked 18",
  "w-run-says=completed attempt 1 completed 1/1 imported 1 observed 30 requested 1 | xy4 imported 30",
  "w-run-references=16",
  "w-another-run=ran 1 1 1 0 | processed 1 | recorded 47; refreshed 13; source-payload-chunk-recorded 12 | asked 18",
  "w-another-run-says=completed attempt 1 completed 1/1 imported 1 observed 30 requested 1 | xy4 imported 30",
  "w-another-run-references=16",
  "w-kept=ran 1 1 1 0 | asked 2 | completed attempt 1 completed 1/1 imported 1 observed 30 requested 1 | recorded 47; refreshed 13; source-payload-chunk-recorded 12",
  "w-kept-incumbent=processed 1 | asked 18",
  "f-first=ran 1 1 1 0 | processed 1 | recorded 10 | asked 11",
  "f-first-says=completed attempt 1 completed 1/1 imported 1 observed 10 requested 1 | xy4 imported 10",
  "f-first-references=16",
  "f-first-decided=created ready tcgdex_en_xy4_1; created ready tcgdex_en_xy4_10; created ready tcgdex_en_xy4_2; created ready tcgdex_en_xy4_3; created ready tcgdex_en_xy4_4; created ready tcgdex_en_xy4_5; created ready tcgdex_en_xy4_6; created ready tcgdex_en_xy4_7; created ready tcgdex_en_xy4_8; created ready tcgdex_en_xy4_9",
  "f-learned=ran 1 1 1 0 | processed 1 | recorded 21; refreshed 1 | asked 12",
  "f-learned-says=completed attempt 1 completed 1/1 imported 1 observed 12 requested 1 | xy4 imported 12 1 of 12 imported products got no merge candidate: 1 has a finish that a reviewed card already holds. 8 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. 4 additive external Catalog Item references were linked to promoted Catalog Items; reviewed Catalog Item facts and identity were not rewritten.",
  "f-learned-references=16",
  "f-learned-decided=created has-conflicts tcgdex_en_xy4_11 unknown-finish; external-catalog-item-reference-linked product:1010; external-catalog-item-reference-linked product:2002; external-catalog-item-reference-linked product:2007; external-catalog-item-reference-linked product:2008; refreshed ready tcgdex_en_xy4_4",
  "f-learned-again=ran 1 1 1 0 | processed 1 | recorded 21; refreshed 13 | asked 12",
  "f-learned-again-says=completed attempt 1 completed 1/1 imported 1 observed 12 requested 1 | xy4 imported 12 1 of 12 imported products got no merge candidate: 1 has a finish that a reviewed card already holds. 8 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. No reviewed Catalog Item facts or identity were rewritten; non-additive evidence remains preserved under the reviewed decision.",
  "f-learned-again-references=16",
  "f-learned-again-decided=refreshed has-conflicts tcgdex_en_xy4_11 unknown-finish; refreshed ready tcgdex_en_xy4_4",
  "x-waited=ran 1 1 1 0 | completed attempt 1 completed 1/1 imported 1 observed 3 requested 1 | recorded 3 | processed 1",
  "x-waited-references=16",
  "x-busy=ran 1 0 0 1 | queued attempt 4 processing 0/1 | ",
  "x-busy-last=ran 1 1 1 0 | completed attempt 5 completed 1/1 failed 1 requested 1 | sv1 failed 0 Other sets are being created right now. Try again shortly.",
  "y-turn=ran 1 1 1 0 | running attempt 1 processing 0/1 | true",
  "y-next=ran 1 1 1 0 | completed attempt 1 completed 1/1 imported 1 observed 60 requested 1 | recorded 60",
  "y-says=sv2 imported 60",
  "y-incumbent=processed 1",
  "y-references=16",
  "y-run-turn=ran 1 1 1 0 | running attempt 1 processing 0/1 | true",
  "y-run-next=ran 1 1 1 0 | completed attempt 1 completed 1/1 failed 1 observed 59 requested 1 | recorded 59",
  "y-run-says=sv2 failed 59 TCGdex gives no collector number for 1 of the cards of Set sv2, so they were left out: sv2-3. 59 of 59 imported products got no merge candidate: 59 match no accepted scope mapping.",
  "y-run-incumbent=processed 1",
  "y-run-references=16",
  "z-crashed=running attempt 1 processing 0/1 | recorded 25",
  "z-crashed-finished=ran 1 1 1 0 | asked 17 | completed attempt 2 completed 1/1 imported 1 observed 40 requested 1 | processed 1",
];
