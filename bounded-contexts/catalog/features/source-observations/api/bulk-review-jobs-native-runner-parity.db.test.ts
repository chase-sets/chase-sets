import { expect, it } from "vitest";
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
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidateReviewSnapshot,
} from "../domain/catalog-merge-candidate";
import {
  decideSourceObservation,
  evolveSourceObservation,
  initialSourceObservationState,
  type SourceObservationCommand,
  type SourceObservationEvent,
} from "../domain/domain";
import {
  all,
  asked,
  channels,
  configuration,
  counts,
  disturbances,
  drained,
  heads,
  JOB_EVENTS,
  JOBS,
  jobs,
  lane,
  mirrored,
  moving,
  others,
  PENDING,
  schedules,
  servicesOf,
  setup,
  told,
  under,
  UNITS,
  units,
  until,
  WORKER,
  withProbe,
  worked as passes,
  type ProbeInput,
  type Services,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { catalogMergeCandidateStreamId, sourceObservationStreamId } from "./source-observation-stream-identity";

/** A kind that is stored for jobs of an earlier release and that none is asked for any more. */
const RETIRED = "merge-candidate-promote";
const DEFER = "merge-candidate-defer";
const SCOPE = "scope_reviewed";

/** The services of a worker that may be given a provider send window. */
const windowedServicesOf = (target: PgTransactionalPool) =>
  under({ CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true", DEPLOYMENT_ENVIRONMENT: "staging" }, () => servicesOf(target));
// Every column of the events but the ids and times of the lane's own, and the
// order it appended those in. A deferral says twice when it was decided.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN performed_by_user_id='usr_asker' THEN payload-'deferredAt'#-'{audit,decidedAt}' ELSE payload END::text AS payload,
        performed_by_user_id<>'usr_asker' OR NOT payload?'deferredAt' OR (payload->>'deferredAt'~'^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND (payload->>'deferredAt')::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at+interval '1 second'
          AND (NOT payload?'audit' OR payload->'deferredAt'=payload#>'{audit,decidedAt}')) AS decided,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        CASE WHEN performed_by_user_id<>'usr_asker' THEN event_id END AS event_id,
        event_id ~ '^evt_(moved_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        row_number() OVER (PARTITION BY performed_by_user_id ORDER BY global_position) AS turn,
        performed_by_user_id<>'usr_asker' OR recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY stream_id,stream_version`,
  );
const AT = "2026-10-09T00:00:00.000Z";
const markers = {
  sourceProfileKey: "pokemon-tcg",
  sourceProfileVersion: "2026.06.24",
  sourceMappingFingerprint: "sha256:mapping",
};
const promotion = {
  promotionProfileKey: "pokemon-tcg",
  promotionProfileVersion: "2026.06.24",
  promotionPlanFingerprint: "sha256:plan",
};
const actor = { userId: "usr_other", accountId: "acc_other" };

function snapshot(id: string, blocking: boolean): CatalogMergeCandidateReviewSnapshot {
  const observationId = "obs_" + id;
  return {
    identityFingerprint: "sha256:" + id,
    syncRunIds: ["run_reviewed"],
    identity: {
      scopeRecordId: SCOPE,
      collectorNumber: id,
      languageCode: "en",
      productForm: "single-card",
      variantKey: "standard",
      barcode: null,
    },
    membership: [
      {
        observationId,
        syncRunId: "run_reviewed",
        providerKey: "tcgdex",
        externalKey: id,
        sourceRecordHash: "sha256:" + observationId,
        ...markers,
        observedAt: AT,
        addedAt: AT,
      },
    ],
    matches: { catalogItemId: null, productIds: [] },
    proposedCatalogItemFacts: { name: id },
    proposedExternalCatalogItemReferences: [{ providerKey: "tcgdex", externalKey: id }],
    proposedExternalProductReferences: [],
    conflicts: blocking
      ? [
          {
            code: "rarity-mismatch",
            severity: "blocking",
            message: "Providers disagree on rarity.",
            fieldPath: "catalogItem.rarity",
            observationIds: [observationId],
            existingValue: "Rare",
            proposedValue: "Common",
          },
        ]
      : [],
    warnings: [],
    fieldProvenance: [],
    promotionIntent: "create-catalog-item",
  };
}

const config = configuration();
it.skipIf(!config)(
  "rejects and defers Source Observations and defers Merge Candidates natively with the incumbent's claims, order, refusals, appended events, saved progress, results, wakes and handback",
  async () => {
    if (!config) throw new Error("missing catalog bulk review jobs fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const { tables, plainly, copy: copied, elsewhere } = await mirrored(pools.admin, inc);

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      type Wake = Record<string, unknown> & { channel: string };
      const wakes: Wake[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", ({ channel, payload }) => {
        const { emittedAt, ...rest } = JSON.parse(payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ channel, ...rest, emitted: typeof emittedAt });
      });
      for (const channel of channels) await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channels[0], JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const services = new Map([
        [native, servicesOf(native)],
        [inc, servicesOf(inc)],
      ]);
      const windowed = windowedServicesOf(inc);

      // Everything is made on the incumbent's side, and then copied.
      // What a deployment itself leaves, its ledger of migrations for one, stays.
      const deployed = await all(
        inc,
        tables
          .map(({ table }) => `SELECT '${table}' AS name WHERE EXISTS (SELECT FROM "${table}")`)
          .join(" UNION ALL "),
      );
      const emptied = tables.map(({ table }) => table).filter((table) => !deployed.some((row) => row.name === table));
      const gone = () => plainly(emptied.map((table) => `DELETE FROM "${table}"`).join(";"));
      let read = 0;
      const copy = async () => {
        await copied();
        const stored = "SELECT COALESCE(max(global_position),0)::int AS at FROM event_store_events";
        read = Number((await all(native, stored))[0]!.at);
      };
      /** Its rows as its own events leave them. */
      const project = () => drainLocalProjectionHandlerSets("catalog", inc, services.get(inc)!.projectors);

      const store = createPostgresEventStore({ pool: inc });
      const fact = async (streamId: string, eventType: string, payload: JsonObject = {}) => {
        await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: others,
          events: [{ eventType: "catalog." + eventType, payload }],
        });
      };
      const observing = createAggregateCommandHandler({
        eventStore: store,
        codec: createPassthroughDomainEventCodec<SourceObservationEvent>(),
        initialState: () => initialSourceObservationState,
        evolve: evolveSourceObservation,
        decide: decideSourceObservation,
      });
      const merging = createAggregateCommandHandler({
        eventStore: store,
        codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
        initialState: () => initialCatalogMergeCandidateState,
        evolve: evolveCatalogMergeCandidate,
        decide: decideCatalogMergeCandidate,
      });
      const onObservation = async (id: string, ...commands: SourceObservationCommand[]) => {
        for (const command of commands)
          await observing.commandHandler({ streamId: sourceObservationStreamId(id), command, context: others });
      };
      const onCandidate = async (id: string, ...commands: CatalogMergeCandidateCommand[]) => {
        for (const command of commands)
          await merging.commandHandler({ streamId: catalogMergeCandidateStreamId(id), command, context: others });
      };
      const record = (id: string, hash = "first", given: JsonObject = {}, payload: JsonObject = { id }) =>
        ({
          type: "RecordSourceObservation",
          observationId: id,
          syncRunId: "run_reviewed",
          providerKey: "tcgdex",
          externalKey: id,
          sourceUrl: "https://fixture.invalid/" + id,
          languageCode: "en",
          sourceRecordHash: `sha256:${id}:${hash}`,
          sourceUpdatedAt: null,
          observedAt: AT,
          ...markers,
          normalized: { kind: "pokemon-card", name: "Card " + id, languageCode: "en", ...given },
          sourcePayload: payload,
        }) as unknown as SourceObservationCommand;
      const promoted = {
        type: "PromoteSourceObservation",
        catalogItemId: "itm_promoted",
        promotedAt: AT,
        ...promotion,
      } as SourceObservationCommand;
      const rejected: SourceObservationCommand = { type: "RejectSourceObservation", reason: "Not a card." };
      const deferred: SourceObservationCommand = { type: "DeferSourceObservation", reason: "Later.", deferredAt: AT };
      const planned = {
        type: "RecordSourceObservationPromotionPlan",
        catalogItemId: "itm_planned",
        ...promotion,
      } as SourceObservationCommand;
      /** Every way an observation's stream may leave it. */
      const histories: Record<string, (id: string) => readonly SourceObservationCommand[]> = {
        observed: (id) => [record(id)],
        changed: (id) => [record(id), promoted, record(id, "second")],
        promoted: (id) => [record(id), promoted],
        referenced: (id) => [
          record(id),
          {
            type: "PromoteSourceObservationReference",
            referenceRecordId: "ref_promoted",
            promotedAt: AT,
            ...promotion,
          } as SourceObservationCommand,
        ],
        rejected: (id) => [record(id), rejected],
        deferred: (id) => [record(id), deferred],
        planned: (id) => [record(id), planned],
        refreshed: (id) => [record(id), promoted, record(id, "second"), deferred, record(id, "second")],
        // A record too large for one event is stored in parts, first of its source
        // and then of what the import made of it too.
        large: (id) => [record(id, "first", {}, { text: "source ".repeat(20_000) })],
        larger: (id) => [
          record(id, "first", { flavorText: "facts ".repeat(20_000) }, { text: "source ".repeat(20_000) }),
        ],
      };
      const observe = async (...ids: string[]) => {
        for (const id of ids) await onObservation(id, ...histories[id.split("_")[1]!]!(id));
        return ids;
      };
      const every = (suffix: string) => observe(...Object.keys(histories).map((what) => `obs_${what}_${suffix}`));
      /** So many observations to review, for the cases that are about the lane. */
      const batch = async (count: number) => {
        const made = await observe(...Array.from({ length: count }, (_, i) => "obs_observed_" + (i + 1)));
        await project();
        return made;
      };
      const rows = "catalog_source_observations";
      /** Another row like that one. */
      const alike = (id: string, given: JsonObject) =>
        inc.query(
          `INSERT INTO ${rows} SELECT (jsonb_populate_record(t,$2::text::jsonb)).* FROM ${rows} t WHERE observation_id=$1`,
          [id, JSON.stringify(given)],
        );

      const create = (id: string, blocking = true): CatalogMergeCandidateCommand => ({
        type: "CreateCatalogMergeCandidate",
        candidateId: id,
        snapshot: snapshot(id, blocking),
        createdAt: AT,
      });
      const marked: CatalogMergeCandidateCommand = {
        type: "MarkCatalogMergeCandidateStale",
        reason: "A member changed.",
        staleAt: AT,
        triggeredByObservationIds: ["obs_other"],
      };
      const put = (reason = "Not now."): CatalogMergeCandidateCommand => ({
        type: "DeferCatalogMergeCandidate",
        reason,
        actor,
        deferredAt: AT,
      });
      const approved: CatalogMergeCandidateCommand = {
        type: "PromoteCatalogMergeCandidate",
        reason: "Right.",
        actor,
        promotedAt: AT,
      };
      const onMerge = (id: string, type: string, payload: JsonObject) =>
        fact(catalogMergeCandidateStreamId(id), "merge-candidate." + type, { candidateId: id, ...payload });
      const conflicting = async (...ids: string[]) => {
        for (const id of ids) await onCandidate(id, create(id));
        return ids;
      };

      const review = async (
        action: "reject" | "defer",
        ids: readonly string[],
        reason?: string,
        by = services.get(inc)!,
      ) =>
        (
          await by.sourceObservations.enqueueBulkReviewJob({
            action,
            observationIds: ids,
            reason: reason ?? null,
            context: asked,
          })
        ).jobId;
      /** A job over these candidates, whichever of them its scope would have listed. */
      const setAside = async (ids: readonly string[], reason?: string, kind = DEFER, by = services.get(inc)!) => {
        const { jobId } = await by.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
          kind: DEFER,
          scopeRecordId: SCOPE,
          reason: reason ?? null,
          context: asked,
        });
        await inc.query(`DELETE FROM ${UNITS} WHERE job_id=$1`, [jobId]);
        await inc.query(
          `INSERT INTO ${UNITS} (job_id,unit_id,unit_kind,state,payload,created_at,updated_at)
            SELECT $1,id,$2,'queued',jsonb_build_object('candidateId',id),now(),now() FROM unnest($3::text[]) AS id`,
          [jobId, kind, ids],
        );
        await inc.query(
          `UPDATE ${JOBS} SET job_kind=$2,progress=progress||jsonb_build_object('total',$3::int) WHERE job_id=$1`,
          [jobId, kind, ids.length],
        );
        return jobId;
      };

      /** Every claim of the open units is over, and every wait. */
      const lapse = async (dbs: readonly PgQueryable[] = [native, inc]) => {
        for (const db of dbs) {
          await db.query(`UPDATE ${UNITS} SET claimed_until=claimed_until-interval '1 day' WHERE state='running'`);
          await db.query(`UPDATE ${UNITS} SET updated_at=updated_at-interval '1 day' WHERE state='queued'`);
        }
      };
      const ts = async (
        db = inc,
        plane = otherControl,
        { worker = WORKER, signal, by }: { worker?: string; signal?: AbortSignal; by?: Services } = {},
      ) => {
        return drained(by ?? services.get(db)!, plane, { worker, signal });
      };

      const line = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        (await all(db, sql, values)).map((row) => String(row.line)).join("; ");
      /** Where a job stands, and how its records ended. */
      const state = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),progress->>'status',error_message,
            (SELECT string_agg(key||' '||value,' ' ORDER BY key)
              FROM jsonb_each_text(CASE jsonb_typeof(result) WHEN 'object' THEN result-'outcomes' END) WHERE value<>'0')) AS line
            FROM ${JOBS} WHERE job_id=$1`,
          [job],
        );
      /** What became of each of a job's records. */
      const outcomes = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',COALESCE(record->>'observationId',record->>'candidateId'),record->>'status',record->>'catalogItemId',record->>'reason') AS line
            FROM ${JOBS},jsonb_array_elements(result->'outcomes') WITH ORDINALITY AS listed(record,at) WHERE job_id=$1 ORDER BY at`,
          [job],
        );
      const unitStates = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',unit_id,state,'attempt '||attempt_count,error_message) AS line FROM ${UNITS} WHERE job_id=$1 ORDER BY unit_id`,
          [job],
        );
      const facts = (db: PgQueryable) =>
        line(
          db,
          "SELECT count(*)||' facts on '||count(DISTINCT stream_id)||' streams' AS line FROM event_store_events WHERE performed_by_user_id='usr_asker'",
        );
      /** What the native lane appended since this was last asked. */
      const news = async () => {
        const appended = await all(
          native,
          `SELECT max(global_position)::int AS at,regexp_replace(event_type,'^catalog\\.','')||' '||count(*) AS line FROM event_store_events
            WHERE performed_by_user_id='usr_asker' AND global_position>$1 GROUP BY event_type ORDER BY event_type`,
          [read],
        );
        read = Math.max(read, ...appended.map((row) => Number(row.at)));
        return appended.map((row) => String(row.line)).join(", ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...said: string[]) => receipts.push(`${tag}=${said.join(" | ")}`);

      const compared = [JOBS, JOB_EVENTS, UNITS, "event_store_events", "event_store_streams"];
      const none = (found: readonly Record<string, unknown>[]) => {
        for (const row of found) expect(Object.values(row)).not.toContain(false);
        return found;
      };
      /** Equal but for the jobs, and the order of their work, where the native lane's own history differs. */
      async function parity(whole = true) {
        const inTurn = (found: readonly Record<string, unknown>[]) =>
          whole ? found : found.map(({ turn: _, ...row }) => row);
        expect(inTurn(none(await events(native)))).toEqual(inTurn(await events(inc)));
        expect(none(await heads(native))).toEqual(await heads(inc));
        expect(await elsewhere(native, compared)).toEqual(await elsewhere(inc, compared));
        expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (!whole) return;
        expect(none(await jobs(native))).toEqual(await jobs(inc));
        expect(none(await units(native))).toEqual(await units(inc));
        expect(none(await told(native))).toEqual(await told(inc));
      }
      /** A job ends as its undisturbed twin does, whatever befell it before. */
      const sameEnd = async (job: string) => {
        const sql = `SELECT status,progress::text AS progress,result::text AS result,error_message FROM ${JOBS} WHERE job_id=$1`;
        expect(await all(native, sql, [job])).toEqual(await all(inc, sql, [job]));
      };
      const { busy, asleep, working, ended, hinder, unhinder, against } = disturbances(pools.admin);
      /** A pass whose record another changes between its read and its append. */
      let moves = 0;
      const raced = async (streamId: string, eventType: string, payload: JsonObject, probe: () => Promise<string>) => {
        const other = moving(streamId, "catalog." + eventType, payload, `evt_moved_${++moves}`);
        return [await against(native, ...other, probe), await against(inc, ...other, () => ts())] as const;
      };

      await withProbe(config, passwords, async (start) => {
        /**
         * One pass. The worker's question before it finds something whenever the pass does, and else only a unit
         * that another worker has.
         */
        const probe = async (input?: ProbeInput) => {
          const pending = (await all(native, PENDING)).length > 0;
          const open = await all(native, `SELECT 1 FROM ${UNITS} WHERE state IN ('queued', 'running') LIMIT 1`);
          const receipt = await start(input).receipt();
          if (/^ran [1-9]/u.test(receipt)) expect(pending, receipt).toBe(true);
          else if (pending) expect(open, receipt).toHaveLength(1);
          return receipt;
        };
        const worked = (input?: ProbeInput) => passes(() => probe(input));
        /** Both lanes until they are idle, and what each left. */
        const both = async (tag: string) => {
          counts.taken();
          note(tag, await worked(), await ts(), await news());
          await parity();
          const { ours, theirs } = counts.taken();
          expect(ours, tag).toEqual(theirs);
        };

        await copy();
        const otherLease = {
          leaseName: "job:" + lane,
          ownerId: "other-worker",
          ttlMs: 30_000,
          renewIntervalMs: 1_500,
        };
        await tryRunWithRenewedLease(createPostgresWorkerLeasePort(control), otherLease, async () =>
          note("a-contended", await probe(), await ts(native, control)),
        );
        await both("a-idle");
        note("a-interval", await probe({ interval: 300_000 }), await probe({ interval: 300_000 }), await probe());
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await both("a-due-again");
        console.info("a: contended, idle and not due");

        // Every way a stream may leave an observation, one its row knows nothing of,
        // and one that has no row. The second job of each pair finds the rows as they
        // were before the first.
        const [ones, twos] = [await every("a"), await every("b")];
        const since = await observe("obs_observed_promoted", "obs_changed_promoted");
        await project();
        for (const id of since) await onObservation(id, promoted);
        await alike("obs_observed_a", { observation_id: "obs_streamless", external_key: "streamless" });
        const [first, second] = [[...ones, ...since, "obs_streamless", "obs_unknown"], twos];
        const reviewed = [
          await review("defer", first),
          await review("reject", first, " Seen already. "),
          await review("reject", second),
          await review("defer", second, "Another day."),
        ];
        await copy();
        await both("b-reviewed");
        for (const job of reviewed) note("b-reviewed-says", await state(native, job), await outcomes(native, job));
        await gone();
        console.info("b: every kind of observation");

        // The reason and the ids as they were asked for, and as an earlier release may
        // have stored them.
        const made = await batch(16);
        const worded: string[] = [];
        for (const [i, reason] of [undefined, "  ", " Twice. ", ...["", "   ", " told ", "\u00a0told\u00a0"]].entries())
          for (const [j, action] of (["reject", "defer"] as const).entries()) {
            const job = await review(action, [made[i * 2 + j]!], reason);
            worded.push(job);
            if (i > 2)
              await inc.query(
                `UPDATE ${JOBS} SET payload=jsonb_set(payload,'{reason}',to_jsonb($2::text)) WHERE job_id=$1`,
                [job, reason],
              );
          }
        const named = await review("reject", [" obs_observed_15 ", "", "obs_observed_15", "obs_observed_16"]);
        await inc.query(
          `UPDATE ${UNITS} SET payload=jsonb_set(payload,'{observationId}',$2) WHERE job_id=$1 AND unit_id=$3`,
          [named, '"  "', "obs_observed_15"],
        );
        await inc.query(
          `UPDATE ${UNITS} SET payload=jsonb_set(payload,'{observationId}',$2) WHERE job_id=$1 AND unit_id=$3`,
          [named, '" obs_observed_16 "', "obs_observed_16"],
        );
        await copy();
        await both("c-worded");
        note(
          "c-worded-says",
          await line(
            native,
            "SELECT split_part(event_type,'.',3)||' '||quote_literal(payload->>'reason') AS line FROM event_store_events WHERE performed_by_user_id='usr_asker' ORDER BY global_position",
          ),
        );
        for (const job of [...worded, named]) note("c-worded-outcome", await outcomes(native, job));
        await gone();
        // A list's filter finds its observations when the job is asked for.
        await batch(3);
        const { jobId: filtered } = await services.get(inc)!.sourceObservations.enqueueBulkReviewJob({
          action: "reject",
          scope: { provider: " tcgdex ", language: "en", search: "obs_observed", setId: " " },
          context: asked,
        });
        await copy();
        await both("c-filtered");
        note("c-filtered-says", await state(native, filtered), await outcomes(native, filtered));
        await gone();
        console.info("c: reasons and ids");

        // Every way a stream may leave a candidate. The second job finds what the first
        // deferred.
        const splitting = (id: string) => ({
          status: "has-conflicts",
          remainingSnapshot: snapshot(id + "_rest", true),
          splitCandidateId: id + "_new",
          splitSnapshot: snapshot(id + "_new", false),
          splitAt: AT,
          audit: { reason: "Two cards." },
        });
        const joined = { ...snapshot("other", false).membership[0]! };
        const add = { type: "AddObservationToCatalogMergeCandidate", member: joined, updatedAt: AT } as const;
        const merges: Record<string, (id: string) => Promise<unknown>> = {
          ready: (id) => onCandidate(id, create(id, false)),
          conflicting: (id) => onCandidate(id, create(id)),
          stale: (id) => onCandidate(id, create(id, false), marked),
          superseded: (id) =>
            onCandidate(id, create(id), {
              type: "SupersedeCatalogMergeCandidate",
              successorCandidateIds: ["mrg_next"],
              supersededAt: AT,
            }),
          grown: (id) => onCandidate(id, create(id, false), add),
          shrunk: (id) =>
            onCandidate(id, create(id, false), add, {
              type: "RemoveObservationFromCatalogMergeCandidate",
              observationId: joined.observationId,
              reason: "Not the same card.",
              removedAt: AT,
            }),
          split: (id) => onCandidate(id, create(id, false)).then(() => onMerge(id, "split", splitting(id))),
          updated: (id) =>
            onCandidate(id, create(id), {
              type: "UpdateCatalogMergeCandidate",
              snapshot: snapshot(id + "_again", false),
              reason: "Corrected.",
              actor,
              updatedAt: AT,
            }),
          refreshed: (id) =>
            onCandidate(id, create(id, false), {
              type: "RefreshCatalogMergeCandidate",
              snapshot: snapshot(id + "_again", true),
              refreshedAt: AT,
            }),
          ignored: (id) =>
            onCandidate(id, create(id), {
              type: "IgnoreCatalogMergeCandidate",
              reason: "Never.",
              actor,
              ignoredAt: AT,
            }),
          deferred: (id) => onCandidate(id, create(id), put()),
          promoted: (id) => onCandidate(id, create(id, false), approved),
          planned: (id) =>
            onCandidate(id, create(id, false), approved).then(() =>
              onMerge(id, "promotion-planned", { plan: {}, plannedAt: AT }),
            ),
          applied: (id) =>
            onCandidate(id, create(id, false), approved).then(async () => {
              await onMerge(id, "promotion-planned", { plan: {}, plannedAt: AT });
              await onMerge(id, "promotion-applied", { catalogItemId: "itm_applied", appliedAt: AT });
            }),
          resumed: (id) => onCandidate(id, create(id)),
        };
        const candidates = Object.keys(merges).map((what) => "mrg_" + what);
        for (const [what, make] of Object.entries(merges)) await make("mrg_" + what);
        const swept = await setAside([...candidates, "mrg_unknown"]);
        // Its own job deferred this one before it could say so.
        await onCandidate("mrg_resumed", put(`Whatever it was. (bulk job ${swept})`));
        const sweptAgain = await setAside(candidates, " Once more. ");
        await copy();
        await both("d-set-aside");
        for (const job of [swept, sweptAgain])
          note("d-set-aside-says", await state(native, job), await outcomes(native, job));
        await gone();
        // A scope lists its candidates when the job is asked for.
        await conflicting("mrg_listed", "mrg_also");
        await project();
        const { jobId: listed } = await services.get(inc)!.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
          kind: DEFER,
          scopeRecordId: SCOPE,
          context: asked,
        });
        await copy();
        await both("d-listed");
        note("d-listed-says", await state(native, listed), await outcomes(native, listed));
        await gone();
        // The reason of a scope's job stays as it was stored.
        await conflicting("mrg_padded", "mrg_blank");
        for (const [id, reason] of [
          ["mrg_padded", "  Padded  "],
          ["mrg_blank", ""],
        ] as const) {
          const job = await setAside([id]);
          await inc.query(
            `UPDATE ${JOBS} SET payload=jsonb_set(payload,'{reason}',to_jsonb($2::text)) WHERE job_id=$1`,
            [job, reason],
          );
        }
        await copy();
        await both("d-worded");
        note(
          "d-worded-says",
          await line(
            native,
            "SELECT quote_literal(regexp_replace(payload#>>'{audit,reason}','job_\\w+','it')) AS line FROM event_store_events WHERE performed_by_user_id='usr_asker' ORDER BY global_position",
          ),
        );
        await gone();
        // Observations go first, whichever job is the older.
        await conflicting("mrg_waits");
        await setAside(["mrg_waits"]);
        await review("reject", await batch(2));
        await copy();
        await both("d-order");
        note(
          "d-order-says",
          await line(
            native,
            "SELECT split_part(event_type,'.',2) AS line FROM event_store_events WHERE performed_by_user_id='usr_asker' ORDER BY global_position",
          ),
        );
        await gone();
        console.info("d: candidates");

        // A job of a kind that none is asked for any more says so, and one without the
        // context it was asked in cannot be worked on.
        await conflicting("mrg_e", "mrg_kept");
        const older = await setAside(["mrg_e", "mrg_kept"], undefined, RETIRED);
        const contextless = [
          await review("reject", await batch(2)),
          await setAside(["mrg_e"]),
          await setAside(["mrg_kept"], undefined, RETIRED),
        ];
        await inc.query(`UPDATE ${JOBS} SET event_context=NULL WHERE job_id=ANY($1)`, [contextless]);
        await copy();
        await both("e-refused");
        for (const job of [older, ...contextless])
          note("e-refused-says", await state(native, job), await outcomes(native, job));
        await gone();
        // One that is deferred by a version of the promotion fails, and the one behind it does not.
        await conflicting("mrg_e", "mrg_then");
        const malformed = await setAside(["mrg_e"]);
        const behind = await setAside(["mrg_then"]);
        await inc.query(`UPDATE ${JOBS} SET payload=payload||'{"promotionApplicationVersion":1}' WHERE job_id=$1`, [
          malformed,
        ]);
        await copy();
        const nameless = (words: string) => words.replaceAll(malformed, "job_it");
        await both("e-malformed");
        note("e-malformed-says", nameless(await unitStates(native, malformed)), await unitStates(native, behind));
        await gone();
        // A stream no version of Catalog writes, or that has lost an event, fails its
        // record and no other.
        const plain = await batch(1);
        await conflicting("mrg_repainted", "mrg_gap", "mrg_early");
        await onCandidate("mrg_gap", put());
        const written = (id: string, given: JsonObject = {}) => {
          const { type: _, ...data } = record(id) as unknown as JsonObject & { type: string };
          return { ...data, ...given } as JsonObject;
        };
        const header = {
          normalized: undefined as never,
          normalizedEvidenceEncoding: "json-utf8-base64-v1",
          normalizedEvidenceChunkCount: 2,
        };
        const chunk = (id: string, given: JsonObject = {}): JsonObject => ({
          observationId: id,
          sourceRecordHash: `sha256:${id}:first`,
          chunkIndex: 0,
          chunkCount: 2,
          encodedNormalizedEvidence: "e30=",
          ...given,
        });
        const odd: Record<string, readonly (readonly [string, JsonObject])[]> = {
          obs_repainted: [["repainted", {}]],
          obs_legacy: [["recorded", written("obs_legacy", { sourceProfileVersion: " Legacy " })]],
          obs_unmarked: [["recorded", written("obs_unmarked", { sourceMappingFingerprint: " " })]],
          obs_unplanned: [
            ["recorded", written("obs_unplanned")],
            ["promoted", { catalogItemId: "itm_a", promotedAt: AT }],
          ],
          obs_unasked: [
            ["recorded", written("obs_unasked")],
            ["source-payload-chunk-recorded", chunk("obs_unasked")],
          ],
          obs_unasked_facts: [
            ["recorded", written("obs_unasked_facts")],
            ["normalized-evidence-chunk-recorded", chunk("obs_unasked_facts")],
          ],
          obs_miscounted: [
            ["recorded", written("obs_miscounted", header)],
            ["normalized-evidence-chunk-recorded", chunk("obs_miscounted", { chunkCount: 3 })],
          ],
          obs_disordered: [
            ["recorded", written("obs_disordered", header)],
            ["normalized-evidence-chunk-recorded", chunk("obs_disordered", { chunkIndex: 1 })],
          ],
          obs_elsewhere: [
            ["recorded", written("obs_elsewhere", header)],
            ["normalized-evidence-chunk-recorded", chunk("obs_other")],
          ],
          obs_earlier: [
            ["recorded", written("obs_earlier", header)],
            ["normalized-evidence-chunk-recorded", chunk("obs_earlier", { sourceRecordHash: "sha256:before" })],
          ],
          obs_partial: [
            ["recorded", written("obs_partial", header)],
            ["normalized-evidence-chunk-recorded", chunk("obs_partial")],
          ],
          obs_gap: [
            ["recorded", written("obs_gap")],
            ["deferred", { reason: "Later.", deferredAt: AT, reviewStatus: "observed" }],
          ],
          obs_ahead: [["recorded", written("obs_ahead")]],
        };
        for (const [id, story] of Object.entries(odd)) {
          for (const [type, payload] of story)
            await fact(
              sourceObservationStreamId(id),
              "source-observation." + type,
              JSON.parse(JSON.stringify(payload)) as JsonObject,
            );
          await alike(plain[0]!, { observation_id: id, external_key: id });
        }
        await fact(catalogMergeCandidateStreamId("mrg_repainted"), "merge-candidate.repainted");
        await fact(catalogMergeCandidateStreamId("mrg_uncreated"), "merge-candidate.superseded", {
          candidateId: "mrg_uncreated",
          successorCandidateIds: [],
          releasedObservationIds: [],
          reason: "None.",
          supersededAt: AT,
        });
        await plainly("DELETE FROM event_store_events WHERE stream_version=1 AND stream_id=ANY($1)", [
          [sourceObservationStreamId("obs_gap"), catalogMergeCandidateStreamId("mrg_gap")],
        ]);
        await inc.query("UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1", [
          sourceObservationStreamId("obs_ahead"),
        ]);
        const unread = [
          await review("reject", [...Object.keys(odd), ...plain]),
          await setAside(["mrg_repainted", "mrg_gap", "mrg_uncreated", "mrg_early"]),
        ];
        await copy();
        note("e-unread", await worked(), await ts(), await news());
        // A head that is not at the last event looks like one that moved, so its record is tried again.
        for (const db of [native, inc]) {
          note(
            "e-unread-waits",
            await line(
              db,
              `SELECT unit_id||' '||state||' attempt '||attempt_count AS line FROM ${UNITS} WHERE state='queued' AND attempt_count>0`,
            ),
          );
          await db.query(`UPDATE ${UNITS} SET attempt_count=14 WHERE state='queued' AND attempt_count>0`);
        }
        await lapse();
        note("e-unread-rest", await worked(), await ts(), await news());
        for (const job of unread) for (const db of [native, inc]) note("e-unread-says", await outcomes(db, job));
        await gone();
        console.info("e: refusals");

        // Where provider send windows may be armed, a job that is not bound to the one
        // it was asked in, or to none, is not worked on.
        const bound = await batch(3);
        await conflicting("mrg_f", "mrg_unbound");
        const inWindows = [
          await review("reject", [bound[0]!], undefined, windowed),
          await review("defer", [bound[1]!], undefined, windowed),
          await review("defer", [bound[2]!], undefined, windowed),
          await setAside(["mrg_f"], undefined, DEFER, windowed),
          await setAside(["mrg_unbound"], undefined, DEFER, windowed),
          await setAside(["mrg_unbound"], undefined, RETIRED, windowed),
        ];
        await plainly("DELETE FROM catalog_provider_send_job_bindings WHERE job_id=ANY($1)", [
          [inWindows[1], inWindows[4], inWindows[5]],
        ]);
        await plainly(
          "UPDATE catalog_provider_send_job_bindings SET window_id='window_armed',phase='pass',pass=1 WHERE job_id=$1",
          [inWindows[2]],
        );
        await copy();
        note("f-windows", await worked({ windows: true }), await ts(inc, otherControl, { by: windowed }), await news());
        await parity();
        for (const job of inWindows) note("f-windows-says", await state(native, job), await outcomes(native, job));
        await gone();
        console.info("f: provider send windows");

        // Jobs that no unit is left to end: at once, once they are five minutes old, or
        // not while their units may still be on their way.
        const reconciled: Record<string, string> = {};
        const left = await batch(1);
        for (const age of ["young", "old"] as const) {
          reconciled[age + "-none"] = await review("reject", left);
          reconciled[age + "-empty"] = await review("reject", left);
          reconciled[age + "-carried"] = await review("defer", left);
          reconciled[age + "-ended"] = await review("defer", left);
          reconciled[age + "-more"] = await review("defer", left);
          reconciled[age + "-reapplied"] = await review("defer", left);
          reconciled[age + "-promoted-none"] = await review("reject", left);
          reconciled[age + "-set-aside-none"] = await setAside(["mrg_g"]);
          reconciled[age + "-set-aside-empty"] = await setAside([]);
          reconciled[age + "-set-aside-ended"] = await setAside(["mrg_g"]);
          reconciled[age + "-set-aside-short"] = await setAside(["mrg_g"]);
          reconciled[age + "-set-aside-retired"] = await setAside(["mrg_g"], undefined, RETIRED);
        }
        const those = (...whats: readonly string[]) =>
          whats.flatMap((what) => [reconciled["young-" + what], reconciled["old-" + what]]);
        await inc.query(`UPDATE ${JOBS} SET progress=progress||'{"total":0}' WHERE job_id=ANY($1)`, [those("empty")]);
        await inc.query(`DELETE FROM ${UNITS} WHERE job_id=ANY($1)`, [
          those("none", "empty", "carried", "promoted-none", "set-aside-none"),
        ]);
        await inc.query(
          `UPDATE ${UNITS} SET state='completed',attempt_count=1,completed_at=created_at,result=jsonb_build_object(
            CASE WHEN unit_kind LIKE 'merge%' THEN 'candidateId' ELSE 'observationId' END,unit_id,'status','deferred','catalogItemId',NULL,'reason',NULL)
            WHERE job_id=ANY($1)`,
          [those("ended", "more", "reapplied", "set-aside-ended", "set-aside-short", "set-aside-retired")],
        );
        await inc.query(
          `UPDATE ${JOBS} SET job_kind='reapply',payload=payload||'{"action":"reapply"}' WHERE job_id=ANY($1)`,
          [those("reapplied")],
        );
        await inc.query(
          `UPDATE ${JOBS} SET job_kind='promote',payload=payload||'{"action":"promote"}' WHERE job_id=ANY($1)`,
          [those("promoted-none")],
        );
        await inc.query(
          `UPDATE ${UNITS} SET unit_kind='reapply',result=result||'{"status":"reapplied"}' WHERE job_id=ANY($1)`,
          [those("reapplied")],
        );
        await inc.query(
          `UPDATE ${JOBS} SET result='{"requested":2,"outcomes":[{"observationId":"obs_before","status":"skipped","catalogItemId":null,"reason":"Seen."},{"observationId":"obs_again","status":"reapplied","catalogItemId":null,"reason":null}]}'
            WHERE job_id=ANY($1)`,
          [[reconciled["young-carried"], reconciled["old-carried"], reconciled["old-more"]]],
        );
        await inc.query(`UPDATE ${JOBS} SET progress=progress||'{"total":3}' WHERE job_id=ANY($1)`, [
          those("more", "set-aside-short"),
        ]);
        await inc.query(`UPDATE ${JOBS} SET created_at=created_at-interval '5 minutes' WHERE job_id=ANY($1)`, [
          Object.entries(reconciled).flatMap(([what, job]) => (what.startsWith("old") ? [job] : [])),
        ]);
        await copy();
        await both("g-reconciled");
        for (const [what, job] of Object.entries(reconciled)) note("g-" + what, await state(native, job));
        await gone();
        console.info("g: jobs without an open unit");

        // A unit is tried until it ends. Either fails one whose claims were lost ten
        // times in a row, as its work may be what ends the worker.
        const worn = await review("reject", await batch(1));
        await inc.query(`UPDATE ${UNITS} SET attempt_count=10,updated_at=updated_at-interval '1 day' WHERE job_id=$1`, [
          worn,
        ]);
        await copy();
        await both("h-worn");
        note("h-worn-says", await unitStates(native, worn), await state(native, worn));
        await gone();
        await conflicting("mrg_fatal", "mrg_nearly");
        const fatal = [await review("reject", await batch(2)), await setAside(["mrg_fatal", "mrg_nearly"])];
        await inc.query(`UPDATE ${JOBS} SET status='running',started_at=created_at WHERE job_id=ANY($1)`, [fatal]);
        await inc.query(
          `UPDATE ${UNITS} SET state='running',attempt_count=10,claim_owner_id='lost-worker',
            claim_token='durable-job-claim_lost~'||CASE WHEN unit_id IN ('obs_observed_1','mrg_fatal') THEN 9 ELSE 8 END,claimed_until=created_at WHERE job_id=ANY($1)`,
          [fatal],
        );
        await copy();
        note("h-lost", await worked(), await ts());
        for (const job of fatal)
          for (const db of [native, inc])
            note("h-lost-says", await unitStates(db, job), await state(db, job), await outcomes(db, job));
        await gone();
        console.info("h: attempts");

        // Another worker's claim is left alone for as long as it lasts, and one unit
        // claimed is as many as the workflow may have.
        const [held, waits] = await batch(2);
        const taken = await review("reject", [held!]);
        await review("reject", [waits!]);
        await inc.query(`UPDATE ${JOBS} SET status='running',started_at=created_at WHERE job_id=$1`, [taken]);
        await inc.query(
          `UPDATE ${UNITS} SET state='running',attempt_count=1,claim_owner_id='other-worker',claim_token='durable-job-claim_other',claimed_until=now()+interval '1 hour' WHERE job_id=$1`,
          [taken],
        );
        await copy();
        await both("i-claimed");
        await lapse();
        await both("i-lapsed");
        note("i-says", await state(native, taken), await unitStates(native, taken));
        await gone();
        console.info("i: claims of another worker");

        // A record whose stream moved meanwhile is decided again on another attempt, on what the
        // stream says then.
        const race = async (tag: string, job: string, streamId: string, type: string, payload: JsonObject) => {
          await copy();
          note(tag, ...(await raced(streamId, type, payload, probe)), await news());
          for (const db of [native, inc]) note(tag + "-waits", await unitStates(db, job));
          await lapse();
          note(tag + "-again", await worked(), await ts(), await news());
          for (const db of [native, inc]) note(tag + "-says", await outcomes(db, job), await unitStates(db, job));
          await parity(false);
          await gone();
        };
        const onFirst = sourceObservationStreamId("obs_observed_1");
        const again = { reason: "Theirs.", deferredAt: AT, reviewStatus: "observed" };
        await race("j-deferred", await review("reject", await batch(1)), onFirst, "source-observation.deferred", again);
        await race("j-rejected", await review("defer", await batch(1)), onFirst, "source-observation.rejected", {
          reason: "Theirs.",
        });
        const theirs = { reason: "Theirs.", staleAt: AT, triggeredByObservationIds: [], candidateId: "mrg_j" };
        await conflicting("mrg_j");
        await race(
          "j-stale",
          await setAside(["mrg_j"]),
          catalogMergeCandidateStreamId("mrg_j"),
          "merge-candidate.marked-stale",
          theirs,
        );
        await conflicting("mrg_j");
        await race(
          "j-refreshed",
          await setAside(["mrg_j"]),
          catalogMergeCandidateStreamId("mrg_j"),
          "merge-candidate.refreshed",
          {
            candidateId: "mrg_j",
            status: "ready",
            snapshot: snapshot("mrg_j", false),
            refreshedAt: AT,
          },
        );
        console.info("j: streams that moved meanwhile");

        // An operator cancels a scope's job while one of its candidates is under way,
        // which still counts as done.
        await conflicting("mrg_1", "mrg_2", "mrg_3");
        const cancelled = await setAside(["mrg_1", "mrg_2", "mrg_3"]);
        await copy();
        await hinder("PERFORM pg_sleep(1)", [native, inc]);
        for (const [db, pass] of [
          [native, probe],
          [inc, () => ts()],
        ] as const) {
          const running = pass();
          await ended(db, cancelled, 1);
          await until("its second candidate", asleep);
          await services
            .get(db)!
            .sourceObservations.cancelCatalogMergeCandidateBulkJob({ jobId: cancelled, context: asked });
          note("k-cancelled", await running, await state(db, cancelled), await unitStates(db, cancelled));
        }
        await unhinder([native, inc]);
        await parity();
        await gone();
        // A worker of an earlier release began this one. It left what had become of its first candidate
        // in the job's result, and no counts.
        const begun = ["mrg_4", "mrg_5", "mrg_6"];
        await conflicting(...begun);
        const inherited = await setAside(begun);
        const outcome = { candidateId: "mrg_4", status: "deferred", reason: null };
        await inc.query(
          `UPDATE ${UNITS} SET state='completed',attempt_count=1,result=$2,completed_at=now(),updated_at=now()
            WHERE job_id=$1 AND unit_id='mrg_4'`,
          [inherited, outcome],
        );
        await inc.query(
          `UPDATE ${JOBS} SET status='running',started_at=created_at,updated_at=now(),
            progress=progress||'{"phase":"processing","completed":1,"status":"deferred"}',result=$2 WHERE job_id=$1`,
          [
            inherited,
            { requested: 3, promoted: 0, deferred: 1, skippedNotEligible: 0, failed: 0, outcomes: [outcome] },
          ],
        );
        await copy();
        await both("k-older");
        note("k-older-says", await state(native, inherited), await outcomes(native, inherited));
        await gone();
        console.info("k: a cancelled job and one of an earlier release");

        // A worker told to stop finishes the unit it has and takes no other.
        const halted = await review("reject", await batch(3));
        await copy();
        await hinder("PERFORM pg_sleep(1)", [native]);
        const stopping = start();
        await until("a unit under way", asleep);
        stopping.stop();
        note("l-stopped", await stopping.receipt(), await unitStates(native, halted), await state(native, halted));
        await unhinder([native]);
        note("l-finished", await worked(), await unitStates(native, halted), await ts());
        await parity();
        await gone();
        console.info("l: a worker that stops");

        // A worker that dies keeps the lease and its claim until they expire. What it
        // had begun is undone, and the next begins it again on another attempt.
        const orphaned = async (tag: string, job: string) => {
          await copy();
          await hinder("PERFORM pg_sleep(2)", [native]);
          const dying = start();
          await until("a unit under way", asleep);
          await dying.crash();
          await until("the end of its session", async () => !(await working()));
          await unhinder([native]);
          note(tag, await unitStates(native, job), await facts(native), await probe({ owner: "another-worker" }));
          await control.query("UPDATE platform_control_leases SET expires_at=now()");
          note(tag + "-still-claimed", await probe(), await ts(native, control));
          await lapse([native]);
          note(tag + "-finished", await worked(), await unitStates(native, job), await facts(native), await ts());
          await parity(false);
          await sameEnd(job);
          await gone();
        };
        await orphaned("m-crashed", await review("defer", await batch(2)));
        await conflicting("mrg_m");
        await orphaned("m-crashed-aside", await setAside(["mrg_m"]));
        console.info("m: a worker that died");

        // Another worker takes the claim right after the lane made it. That one stands,
        // and neither lane writes anything.
        const robbed = await review("reject", await batch(1));
        await copy();
        for (const db of [native, inc])
          await db.query(`CREATE FUNCTION robbed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$BEGIN
              UPDATE ${UNITS} SET claim_owner_id='other-worker',claim_token='durable-job-claim_other',claimed_until=now()+interval '1 hour'
                WHERE job_id=NEW.job_id AND unit_id=NEW.unit_id; RETURN NULL; END$$;
            CREATE TRIGGER robbed AFTER UPDATE ON ${UNITS} FOR EACH ROW WHEN (OLD.state='queued' AND NEW.state='running') EXECUTE FUNCTION robbed()`);
        note("n-robbed", await probe(), await unitStates(native, robbed), await facts(native));
        note(
          "n-robbed-incumbent",
          await ts().catch((error: Error) => "threw " + error.message),
          await unitStates(inc, robbed),
          await facts(inc),
        );
        for (const db of [native, inc]) await db.query("DROP FUNCTION robbed() CASCADE");
        await lapse();
        note("n-finished", await worked(), await ts(), await facts(native), await facts(inc));
        for (const db of [native, inc])
          note("n-finished-says", await outcomes(db, robbed), await unitStates(db, robbed));
        await parity(false);
        await gone();
        console.info("n: a claim taken over");

        // Another worker takes the lane's lease. What was under way is undone. The unit
        // outlasts a renewal of the lease, which is when its loss is noticed.
        const outlived = await review("reject", await batch(2));
        await copy();
        await hinder("PERFORM pg_sleep(3)", [native]);
        const deposed = start();
        await until("a unit under way", asleep);
        await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("o-deposed", await deposed.receipt(), await unitStates(native, outlived), await facts(native));
        await unhinder([native]);
        await control.query("DELETE FROM platform_control_leases");
        await lapse([native]);
        note("o-finished", await worked(), await unitStates(native, outlived), await facts(native), await ts());
        await parity(false);
        await sameEnd(outlived);
        await gone();
        console.info("o: a lease taken over");

        // What passes is tried again after a wait: fifteen attempts of an observation, which is
        // nine minutes, and five of a candidate. Meanwhile the rest of its job waits too and
        // other jobs do not. What the database refuses for good fails in the lane's own words.
        const hindered = async () => {
          const [one, two, three] = await batch(3);
          await conflicting("mrg_p", "mrg_last");
          const asks = [
            await review("reject", [one!, two!]),
            await setAside(["mrg_p"]),
            await review("reject", [three!]),
            await setAside(["mrg_last"]),
          ];
          await inc.query(
            `UPDATE ${UNITS} SET attempt_count=CASE job_id WHEN $1 THEN 3 WHEN $2 THEN 4 ELSE 14 END,
               updated_at=updated_at-interval '1 day' WHERE job_id=ANY($3)`,
            [asks[1], asks[3], asks.slice(1)],
          );
          await copy();
          return asks;
        };
        const passing = await hindered();
        await hinder("RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'", [native, inc]);
        note("p-passing", await worked(), await ts());
        for (const job of passing)
          for (const db of [native, inc])
            note("p-passing-says", await unitStates(db, job), await state(db, job), await outcomes(db, job));
        await unhinder([native, inc]);
        note("p-waiting", await probe(), await ts());
        // While each open job waits for one of its units, the worker asks for no pass, and none would claim.
        await native.query(
          `UPDATE ${UNITS} SET updated_at=now()+interval '1 hour' WHERE state='queued' AND attempt_count>0`,
        );
        expect(await all(native, PENDING)).toEqual([]);
        expect(await probe()).toMatch(/^ran 0/u);
        await lapse();
        note("p-passed", await worked(), await ts());
        for (const job of passing)
          for (const db of [native, inc]) note("p-passed-says", await unitStates(db, job), await state(db, job));
        await parity(false);
        await gone();
        const refused = await hindered();
        await hinder("RAISE EXCEPTION 'never'", [native, inc]);
        note("p-refused", await worked(), await ts());
        for (const job of refused)
          for (const db of [native, inc]) note("p-refused-says", await unitStates(db, job), await outcomes(db, job));
        await unhinder([native, inc]);
        await parity(false);
        await gone();
        console.info("p: what the database refuses");

        // Those who wait for a job, and the projections of what it changed, hear
        // of each step from either. The incumbent ends a unit before it appends what it decided,
        // in the one transaction, so only each channel has an order.
        await conflicting("mrg_q", "mrg_r");
        await review("defer", await batch(2));
        await setAside(["mrg_q", "mrg_r"]);
        await copy();
        await drainWakes();
        note("q-woke", await worked());
        const woken = await drainWakes();
        note("q-incumbent", await ts());
        const byChannel = (wakes: typeof woken) =>
          channels.map((channel) => wakes.filter((wake) => wake.channel === channel));
        expect(byChannel(woken)).toEqual(byChannel(await drainWakes()));
        note("q-wakes", ...channels.map((channel) => `${woken.filter((wake) => wake.channel === channel).length}`));
        await parity();
        await gone();
        console.info("q: wakes");

        // Two lanes at once, and both runtimes during a handover: one has it at a time.
        await review("reject", await batch(3));
        await copy();
        await hinder("PERFORM pg_sleep(1)", [native]);
        const turn = start();
        await until("its turn", asleep);
        note(
          "r-meanwhile",
          await probe({ owner: "another-worker" }),
          await ts(native, control, { worker: "another-worker" }),
        );
        note("r-turn", await turn.receipt(), await ts());
        await unhinder([native]);
        await parity();
        await gone();
        // Either goes on where the other left the job, a candidate that was deferred but not
        // yet said to be so included.
        for (const [tag, asked] of [
          ["r", async () => setAside(await conflicting("mrg_1", "mrg_2", "mrg_3", "mrg_4"))],
          ["r-observed", async () => review("reject", await batch(4))],
        ] as const) {
          const handed = await asked();
          await copy();
          await hinder("PERFORM pg_sleep(0.5)", [native]);
          const stop = new AbortController();
          const partial = ts(native, control, { signal: stop.signal });
          await ended(native, handed, 1);
          await until("its second unit", asleep);
          stop.abort();
          note(tag + "-incumbent-stopped", await partial);
          await until("rest", async () => !(await busy("pid<>pg_backend_pid() AND state<>'idle'")));
          const turned = start();
          await until("its unit", asleep);
          turned.stop();
          note(tag + "-native-stopped", await turned.receipt(), await unitStates(native, handed));
          await unhinder([native]);
          note(
            tag + "-handed-back",
            await ts(native, control),
            await unitStates(native, handed),
            await facts(native),
            await ts(),
          );
          await parity(false);
          await gone();
        }
        console.info("r: two lanes, handover and handback");

        expect(await schedules(control)).toEqual([{ runner_name: lane, interval_ms: 1, on_interval: true }]);
        expect(await schedules(otherControl)).toEqual([]);
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native pass took, worked through, changed and could not do; what the
// incumbent processed; what the native lane appended.
const RECEIPTS: readonly string[] = [
  "a-contended=contended | contended",
  "a-idle=ran 0 0 0 0 | processed 0 | ",
  "a-interval=ran 0 0 0 0 | not due | not due",
  "a-due-again=ran 0 0 0 0 | processed 0 | ",
  "b-reviewed=ran 48 48 31 0 | processed 48 | source-observation.deferred 9, source-observation.rejected 10",
  "b-reviewed-says=completed completed 14/14 failed deferred 7 failed 4 requested 14 skipped 3 | obs_changed_a deferred itm_promoted; obs_changed_promoted failed Only observed or changed source observations can be deferred.; obs_deferred_a deferred; obs_large_a deferred; obs_larger_a deferred; obs_observed_a deferred; obs_observed_promoted failed Only observed or changed source observations can be deferred.; obs_planned_a deferred itm_planned; obs_promoted_a skipped itm_promoted Source observation is promoted.; obs_referenced_a skipped Source observation is promoted.; obs_refreshed_a deferred itm_promoted; obs_rejected_a skipped Source observation is rejected.; obs_streamless failed Source observation must be recorded first.; obs_unknown failed Source observation was not found.",
  "b-reviewed-says=completed completed 14/14 failed failed 3 rejected 5 requested 14 skipped 6 | obs_changed_a skipped itm_promoted Source observation is already changed.; obs_changed_promoted skipped itm_promoted Source observation is already changed.; obs_deferred_a rejected; obs_large_a rejected; obs_larger_a rejected; obs_observed_a rejected; obs_observed_promoted failed Only observed source observations can transition.; obs_planned_a rejected; obs_promoted_a skipped itm_promoted Source observation is already promoted.; obs_referenced_a skipped Source observation is already promoted.; obs_refreshed_a skipped itm_promoted Source observation is already changed.; obs_rejected_a skipped Source observation is already rejected.; obs_streamless failed Source observation must be recorded first.; obs_unknown failed Source observation was not found.",
  "b-reviewed-says=completed completed 10/10 skipped rejected 5 requested 10 skipped 5 | obs_changed_b skipped itm_promoted Source observation is already changed.; obs_deferred_b rejected; obs_large_b rejected; obs_larger_b rejected; obs_observed_b rejected; obs_planned_b rejected; obs_promoted_b skipped itm_promoted Source observation is already promoted.; obs_referenced_b skipped Source observation is already promoted.; obs_refreshed_b skipped itm_promoted Source observation is already changed.; obs_rejected_b skipped Source observation is already rejected.",
  "b-reviewed-says=completed completed 10/10 skipped deferred 2 failed 5 requested 10 skipped 3 | obs_changed_b deferred itm_promoted; obs_deferred_b failed Only observed or changed source observations can be deferred.; obs_large_b failed Only observed or changed source observations can be deferred.; obs_larger_b failed Only observed or changed source observations can be deferred.; obs_observed_b failed Only observed or changed source observations can be deferred.; obs_planned_b failed Only observed or changed source observations can be deferred.; obs_promoted_b skipped itm_promoted Source observation is promoted.; obs_referenced_b skipped Source observation is promoted.; obs_refreshed_b deferred itm_promoted; obs_rejected_b skipped Source observation is rejected.",
  "c-worded=ran 16 16 16 0 | processed 16 | source-observation.deferred 5, source-observation.rejected 6",
  "c-worded-says=rejected 'Rejected during review.'; deferred 'Deferred during review.'; rejected 'Rejected during review.'; deferred 'Deferred during review.'; rejected 'Twice.'; deferred 'Twice.'; rejected 'told'; deferred 'told'; rejected 'told'; deferred 'told'; rejected 'Rejected during review.'",
  "c-worded-outcome=obs_observed_1 rejected",
  "c-worded-outcome=obs_observed_2 deferred",
  "c-worded-outcome=obs_observed_3 rejected",
  "c-worded-outcome=obs_observed_4 deferred",
  "c-worded-outcome=obs_observed_5 rejected",
  "c-worded-outcome=obs_observed_6 deferred",
  "c-worded-outcome=obs_observed_7 failed Rejection requires a reason.",
  "c-worded-outcome=obs_observed_8 failed Deferral requires a reason.",
  "c-worded-outcome=obs_observed_9 failed Rejection requires a reason.",
  "c-worded-outcome=obs_observed_10 failed Deferral requires a reason.",
  "c-worded-outcome=obs_observed_11 rejected",
  "c-worded-outcome=obs_observed_12 deferred",
  "c-worded-outcome=obs_observed_13 rejected",
  "c-worded-outcome=obs_observed_14 deferred",
  "c-worded-outcome=   failed No outcome.; obs_observed_16 rejected",
  "c-filtered=ran 3 3 3 0 | processed 3 | source-observation.rejected 3",
  "c-filtered-says=completed completed 3/3 rejected rejected 3 requested 3 | obs_observed_1 rejected; obs_observed_2 rejected; obs_observed_3 rejected",
  "d-set-aside=ran 31 31 8 0 | processed 31 | merge-candidate.deferred 7",
  "d-set-aside-says=completed completed 16/16 skipped deferred 8 requested 16 skippedNotEligible 8 | mrg_applied skipped-not-eligible Catalog Merge Candidate is promoted.; mrg_conflicting deferred; mrg_deferred skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_grown deferred; mrg_ignored skipped-not-eligible Catalog Merge Candidate is rejected.; mrg_planned skipped-not-eligible Catalog Merge Candidate is promoted.; mrg_promoted skipped-not-eligible Catalog Merge Candidate is promoted.; mrg_ready skipped-not-eligible Catalog Merge Candidate is ready.; mrg_refreshed deferred; mrg_resumed deferred; mrg_shrunk deferred; mrg_split deferred; mrg_stale deferred; mrg_superseded deferred; mrg_unknown skipped-not-eligible Catalog Merge Candidate was not found.; mrg_updated skipped-not-eligible Catalog Merge Candidate is ready.",
  "d-set-aside-says=completed completed 15/15 skipped requested 15 skippedNotEligible 15 | mrg_applied skipped-not-eligible Catalog Merge Candidate is promoted.; mrg_conflicting skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_deferred skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_grown skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_ignored skipped-not-eligible Catalog Merge Candidate is rejected.; mrg_planned skipped-not-eligible Catalog Merge Candidate is promoted.; mrg_promoted skipped-not-eligible Catalog Merge Candidate is promoted.; mrg_ready skipped-not-eligible Catalog Merge Candidate is ready.; mrg_refreshed skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_resumed skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_shrunk skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_split skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_stale skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_superseded skipped-not-eligible Catalog Merge Candidate is deferred.; mrg_updated skipped-not-eligible Catalog Merge Candidate is ready.",
  "d-listed=ran 2 2 2 0 | processed 2 | merge-candidate.deferred 2",
  "d-listed-says=completed completed 2/2 deferred deferred 2 requested 2 | mrg_also deferred; mrg_listed deferred",
  "d-worded=ran 2 2 2 0 | processed 2 | merge-candidate.deferred 2",
  "d-worded-says='Padded   (bulk job it)'; '(bulk job it)'",
  "d-order=ran 3 3 3 0 | processed 3 | merge-candidate.deferred 1, source-observation.rejected 2",
  "d-order-says=source-observation; source-observation; merge-candidate",
  "e-refused=ran 6 6 6 0 | processed 6 | ",
  "e-refused-says=completed completed 2/2 failed failed 2 requested 2 | mrg_e failed promotion-application-legacy-job: submit a new scope promotion job to apply approved candidates.; mrg_kept failed promotion-application-legacy-job: submit a new scope promotion job to apply approved candidates.",
  "e-refused-says=completed completed 2/2 failed failed 2 requested 2 | obs_observed_1 failed Source Observation bulk job is missing claim context.; obs_observed_2 failed Source Observation bulk job is missing claim context.",
  "e-refused-says=completed completed 1/1 failed failed 1 requested 1 | mrg_e failed Catalog Merge Candidate bulk job is missing claim context.",
  "e-refused-says=completed completed 1/1 failed failed 1 requested 1 | mrg_kept failed Catalog Merge Candidate bulk job is missing claim context.",
  "e-malformed=ran 2 2 2 0 | processed 2 | merge-candidate.deferred 1",
  "e-malformed-says=mrg_e failed attempt 1 Catalog Merge Candidate bulk job job_it is malformed: unexpected promotionApplicationVersion | mrg_then completed attempt 1",
  "e-unread=ran 5 4 4 1 | processed 4 | merge-candidate.deferred 1",
  "e-unread-waits=obs_ahead queued attempt 1",
  "e-unread-waits=obs_ahead queued attempt 1",
  "e-unread-rest=ran 14 13 13 1 | processed 14 | source-observation.rejected 2",
  "e-unread-says=obs_ahead failed Rejection failed.; obs_disordered failed Source Observation normalized evidence chunks must replay in order.; obs_earlier failed Source Observation normalized evidence chunk targets the active source revision.; obs_elsewhere failed Source Observation normalized evidence chunk targets the active observation.; obs_gap failed Rejection failed.; obs_legacy failed Source observation source profile version cannot use the retired legacy marker.; obs_miscounted failed Source Observation normalized evidence chunk count must match its header.; obs_observed_1 rejected; obs_partial rejected; obs_repainted failed Rejection failed.; obs_unasked failed Source Observation payload chunk requires an active assembly.; obs_unasked_facts failed Source Observation normalized evidence chunk requires an active assembly.; obs_unmarked failed Source observation source mapping fingerprint is required.; obs_unplanned failed Promotion profile key is required.",
  "e-unread-says=obs_ahead failed Rejection failed.; obs_disordered failed Source Observation normalized evidence chunks must replay in order.; obs_earlier failed Source Observation normalized evidence chunk targets the active source revision.; obs_elsewhere failed Source Observation normalized evidence chunk targets the active observation.; obs_gap failed Rejection failed.; obs_legacy failed Source observation source profile version cannot use the retired legacy marker.; obs_miscounted failed Source Observation normalized evidence chunk count must match its header.; obs_observed_1 rejected; obs_partial rejected; obs_repainted failed Rejection failed.; obs_unasked failed Source Observation payload chunk requires an active assembly.; obs_unasked_facts failed Source Observation normalized evidence chunk requires an active assembly.; obs_unmarked failed Source observation source mapping fingerprint is required.; obs_unplanned failed Promotion profile key is required.",
  "e-unread-says=mrg_early deferred; mrg_gap failed Catalog Merge Candidate bulk review failed.; mrg_repainted failed Catalog Merge Candidate bulk review failed.; mrg_uncreated failed Catalog Merge Candidate must be created first.",
  "e-unread-says=mrg_early deferred; mrg_gap failed Event stream 'catalog.merge-candidate-mrg_gap' returned stream version 2; inclusive read expected 1.; mrg_repainted failed Unhandled variant: catalog.merge-candidate.repainted; mrg_uncreated failed Catalog Merge Candidate must be created first.",
  "f-windows=ran 6 6 6 0 | processed 6 | merge-candidate.deferred 1, source-observation.deferred 1, source-observation.rejected 1",
  "f-windows-says=completed completed 1/1 rejected rejected 1 requested 1 | obs_observed_1 rejected",
  "f-windows-says=completed completed 1/1 failed failed 1 requested 1 | obs_observed_2 failed Catalog provider-send window stopped (stale-binding).",
  "f-windows-says=completed completed 1/1 deferred deferred 1 requested 1 | obs_observed_3 deferred",
  "f-windows-says=completed completed 1/1 deferred deferred 1 requested 1 | mrg_f deferred",
  "f-windows-says=completed completed 1/1 failed failed 1 requested 1 | mrg_unbound failed Catalog provider-send window stopped (stale-binding).",
  "f-windows-says=completed completed 1/1 failed failed 1 requested 1 | mrg_unbound failed Catalog provider-send window stopped (stale-binding).",
  "g-reconciled=ran 20 20 20 0 | processed 20 | ",
  "g-young-none=queued queued 0/1",
  "g-young-empty=completed completed 0/0",
  "g-young-carried=completed completed 2/2 reapplied requested 2 skipped 1",
  "g-young-ended=completed completed 1/1 deferred deferred 1 requested 1",
  "g-young-more=completed completed 1/1 deferred deferred 1 requested 1",
  "g-young-reapplied=completed completed 1/1 reapplied reapplied 1 requested 1",
  "g-young-promoted-none=queued queued 0/1",
  "g-young-set-aside-none=queued queued 0/1",
  "g-young-set-aside-empty=completed completed 0/0",
  "g-young-set-aside-ended=completed completed 1/1 deferred deferred 1 requested 1",
  "g-young-set-aside-short=queued queued 0/3",
  "g-young-set-aside-retired=completed completed 1/1 deferred deferred 1 requested 1",
  "g-old-none=failed failed 0/1 Source Observation bulk job is missing enumerated work units.",
  "g-old-empty=completed completed 0/0",
  "g-old-carried=completed completed 2/2 reapplied requested 2 skipped 1",
  "g-old-ended=completed completed 1/1 deferred deferred 1 requested 1",
  "g-old-more=completed completed 3/3 deferred deferred 1 requested 3 skipped 1",
  "g-old-reapplied=completed completed 1/1 reapplied reapplied 1 requested 1",
  "g-old-promoted-none=failed failed 0/1 Source Observation bulk job is missing enumerated work units.",
  "g-old-set-aside-none=failed failed 0/1 Catalog Merge Candidate bulk job is missing enumerated work units.",
  "g-old-set-aside-empty=completed completed 0/0",
  "g-old-set-aside-ended=completed completed 1/1 deferred deferred 1 requested 1",
  "g-old-set-aside-short=failed failed 1/3 deferred Catalog Merge Candidate bulk job is missing enumerated work units.",
  "g-old-set-aside-retired=completed completed 1/1 deferred deferred 1 requested 1",
  "h-worn=ran 1 1 1 0 | processed 1 | source-observation.rejected 1",
  "h-worn-says=obs_observed_1 completed attempt 11 | completed completed 1/1 rejected rejected 1 requested 1",
  "h-lost=ran 4 2 2 2 | processed 4",
  "h-lost-says=obs_observed_1 failed attempt 11 Rejection failed.; obs_observed_2 completed attempt 11 | completed completed 2/2 rejected failed 1 rejected 1 requested 2 | obs_observed_1 failed Rejection failed.; obs_observed_2 rejected",
  "h-lost-says=obs_observed_1 failed attempt 11 Rejection failed.; obs_observed_2 completed attempt 11 | completed completed 2/2 rejected failed 1 rejected 1 requested 2 | obs_observed_1 failed Rejection failed.; obs_observed_2 rejected",
  "h-lost-says=mrg_fatal failed attempt 11 Catalog Merge Candidate bulk review failed.; mrg_nearly completed attempt 11 | completed completed 2/2 deferred deferred 1 failed 1 requested 2 | mrg_fatal failed Catalog Merge Candidate bulk review failed.; mrg_nearly deferred",
  "h-lost-says=mrg_fatal failed attempt 11 Catalog Merge Candidate bulk review failed.; mrg_nearly completed attempt 11 | completed completed 2/2 deferred deferred 1 failed 1 requested 2 | mrg_fatal failed Catalog Merge Candidate bulk review failed.; mrg_nearly deferred",
  "i-claimed=ran 0 0 0 0 | processed 0 | ",
  "i-lapsed=ran 2 2 2 0 | processed 2 | source-observation.rejected 2",
  "i-says=completed completed 1/1 rejected rejected 1 requested 1 | obs_observed_1 completed attempt 2",
  "j-deferred=ran 1 0 0 1 | processed 0 | ",
  "j-deferred-waits=obs_observed_1 queued attempt 1",
  "j-deferred-waits=obs_observed_1 queued attempt 1",
  "j-deferred-again=ran 1 1 1 0 | processed 1 | source-observation.rejected 1",
  "j-deferred-says=obs_observed_1 rejected | obs_observed_1 completed attempt 2",
  "j-deferred-says=obs_observed_1 rejected | obs_observed_1 completed attempt 2",
  "j-rejected=ran 1 0 0 1 | processed 0 | ",
  "j-rejected-waits=obs_observed_1 queued attempt 1",
  "j-rejected-waits=obs_observed_1 queued attempt 1",
  "j-rejected-again=ran 1 1 1 0 | processed 1 | ",
  "j-rejected-says=obs_observed_1 failed Only observed or changed source observations can be deferred. | obs_observed_1 failed attempt 2 Only observed or changed source observations can be deferred.",
  "j-rejected-says=obs_observed_1 failed Only observed or changed source observations can be deferred. | obs_observed_1 failed attempt 2 Only observed or changed source observations can be deferred.",
  "j-stale=ran 1 0 0 1 | processed 0 | ",
  "j-stale-waits=mrg_j queued attempt 1",
  "j-stale-waits=mrg_j queued attempt 1",
  "j-stale-again=ran 1 1 1 0 | processed 1 | merge-candidate.deferred 1",
  "j-stale-says=mrg_j deferred | mrg_j completed attempt 2",
  "j-stale-says=mrg_j deferred | mrg_j completed attempt 2",
  "j-refreshed=ran 1 0 0 1 | processed 0 | ",
  "j-refreshed-waits=mrg_j queued attempt 1",
  "j-refreshed-waits=mrg_j queued attempt 1",
  "j-refreshed-again=ran 1 1 0 0 | processed 1 | ",
  "j-refreshed-says=mrg_j skipped-not-eligible Catalog Merge Candidate is ready. | mrg_j skipped attempt 2",
  "j-refreshed-says=mrg_j skipped-not-eligible Catalog Merge Candidate is ready. | mrg_j skipped attempt 2",
  "k-cancelled=ran 2 2 2 0 | failed cancelled 2/3 deferred Operator cancelled candidate review job. deferred 2 requested 3 | mrg_1 completed attempt 1; mrg_2 completed attempt 1; mrg_3 queued attempt 0",
  "k-cancelled=processed 2 | failed cancelled 2/3 deferred Operator cancelled candidate review job. deferred 2 requested 3 | mrg_1 completed attempt 1; mrg_2 completed attempt 1; mrg_3 queued attempt 0",
  "k-older=ran 2 2 2 0 | processed 2 | merge-candidate.deferred 2",
  "k-older-says=completed completed 3/3 deferred deferred 3 requested 3 | mrg_4 deferred; mrg_5 deferred; mrg_6 deferred",
  "l-stopped=ran 1 1 1 0 | obs_observed_1 completed attempt 1; obs_observed_2 queued attempt 0; obs_observed_3 queued attempt 0 | running processing 1/3 rejected",
  "l-finished=ran 2 2 2 0 | obs_observed_1 completed attempt 1; obs_observed_2 completed attempt 1; obs_observed_3 completed attempt 1 | processed 3",
  "m-crashed=obs_observed_1 running attempt 1; obs_observed_2 queued attempt 0 | 0 facts on 0 streams | contended",
  "m-crashed-still-claimed=ran 0 0 0 0 | processed 0",
  "m-crashed-finished=ran 2 2 2 0 | obs_observed_1 completed attempt 2; obs_observed_2 completed attempt 1 | 2 facts on 2 streams | processed 2",
  "m-crashed-aside=mrg_m running attempt 1 | 0 facts on 0 streams | contended",
  "m-crashed-aside-still-claimed=ran 0 0 0 0 | processed 0",
  "m-crashed-aside-finished=ran 1 1 1 0 | mrg_m completed attempt 2 | 1 facts on 1 streams | processed 1",
  "n-robbed=ran 1 0 0 0 | obs_observed_1 running attempt 1 | 0 facts on 0 streams",
  "n-robbed-incumbent=processed 0 | obs_observed_1 running attempt 1 | 0 facts on 0 streams",
  "n-finished=ran 1 1 1 0 | processed 1 | 1 facts on 1 streams | 1 facts on 1 streams",
  "n-finished-says=obs_observed_1 rejected | obs_observed_1 completed attempt 2",
  "n-finished-says=obs_observed_1 rejected | obs_observed_1 completed attempt 2",
  "o-deposed=lease lost | obs_observed_1 running attempt 1; obs_observed_2 queued attempt 0 | 0 facts on 0 streams",
  "o-finished=ran 2 2 2 0 | obs_observed_1 completed attempt 2; obs_observed_2 completed attempt 1 | 2 facts on 2 streams | processed 2",
  "p-passing=ran 4 0 0 4 | processed 2",
  "p-passing-says=obs_observed_1 queued attempt 1; obs_observed_2 queued attempt 0 | running queued 0/2 | ",
  "p-passing-says=obs_observed_1 queued attempt 1; obs_observed_2 queued attempt 0 | queued queued 0/2 | ",
  "p-passing-says=mrg_p queued attempt 4 | running queued 0/1 | ",
  "p-passing-says=mrg_p queued attempt 4 | queued queued 0/1 | ",
  "p-passing-says=obs_observed_3 failed attempt 15 Rejection failed. | completed completed 1/1 failed failed 1 requested 1 | obs_observed_3 failed Rejection failed.",
  "p-passing-says=obs_observed_3 failed attempt 15 Rejection failed. | completed completed 1/1 failed failed 1 requested 1 | obs_observed_3 failed Rejection failed.",
  "p-passing-says=mrg_last failed attempt 5 Catalog Merge Candidate bulk review failed. | completed completed 1/1 failed failed 1 requested 1 | mrg_last failed Catalog Merge Candidate bulk review failed.",
  "p-passing-says=mrg_last failed attempt 5 Retryable Postgres conflict while appending events. | completed completed 1/1 failed failed 1 requested 1 | mrg_last failed Retryable Postgres conflict while appending events.",
  "p-waiting=ran 0 0 0 0 | processed 0",
  "p-passed=ran 3 3 3 0 | processed 3",
  "p-passed-says=obs_observed_1 completed attempt 2; obs_observed_2 completed attempt 1 | completed completed 2/2 rejected rejected 2 requested 2",
  "p-passed-says=obs_observed_1 completed attempt 2; obs_observed_2 completed attempt 1 | completed completed 2/2 rejected rejected 2 requested 2",
  "p-passed-says=mrg_p completed attempt 5 | completed completed 1/1 deferred deferred 1 requested 1",
  "p-passed-says=mrg_p completed attempt 5 | completed completed 1/1 deferred deferred 1 requested 1",
  "p-passed-says=obs_observed_3 failed attempt 15 Rejection failed. | completed completed 1/1 failed failed 1 requested 1",
  "p-passed-says=obs_observed_3 failed attempt 15 Rejection failed. | completed completed 1/1 failed failed 1 requested 1",
  "p-passed-says=mrg_last failed attempt 5 Catalog Merge Candidate bulk review failed. | completed completed 1/1 failed failed 1 requested 1",
  "p-passed-says=mrg_last failed attempt 5 Retryable Postgres conflict while appending events. | completed completed 1/1 failed failed 1 requested 1",
  "p-refused=ran 5 0 0 4 | processed 5",
  "p-refused-says=obs_observed_1 failed attempt 1 Rejection failed.; obs_observed_2 failed attempt 1 Rejection failed. | obs_observed_1 failed Rejection failed.; obs_observed_2 failed Rejection failed.",
  "p-refused-says=obs_observed_1 failed attempt 1 Rejection failed.; obs_observed_2 failed attempt 1 Rejection failed. | obs_observed_1 failed Rejection failed.; obs_observed_2 failed Rejection failed.",
  "p-refused-says=mrg_p failed attempt 4 Catalog Merge Candidate bulk review failed. | mrg_p failed Catalog Merge Candidate bulk review failed.",
  "p-refused-says=mrg_p failed attempt 4 Failed to append events to Postgres event store. | mrg_p failed Failed to append events to Postgres event store.",
  "p-refused-says=obs_observed_3 failed attempt 15 Rejection failed. | obs_observed_3 failed Rejection failed.",
  "p-refused-says=obs_observed_3 failed attempt 15 Rejection failed. | obs_observed_3 failed Rejection failed.",
  "p-refused-says=mrg_last failed attempt 5 Catalog Merge Candidate bulk review failed. | mrg_last failed Catalog Merge Candidate bulk review failed.",
  "p-refused-says=mrg_last failed attempt 5 Failed to append events to Postgres event store. | mrg_last failed Failed to append events to Postgres event store.",
  "q-woke=ran 4 4 4 0",
  "q-incumbent=processed 4",
  "q-wakes=4 | 8",
  "r-meanwhile=contended | contended",
  "r-turn=ran 3 3 3 0 | processed 3",
  "r-incumbent-stopped=processed 1",
  "r-native-stopped=ran 2 2 2 0 | mrg_1 completed attempt 1; mrg_2 completed attempt 2; mrg_3 completed attempt 1; mrg_4 queued attempt 0",
  "r-handed-back=processed 1 | mrg_1 completed attempt 1; mrg_2 completed attempt 2; mrg_3 completed attempt 1; mrg_4 completed attempt 1 | 4 facts on 4 streams | processed 4",
  "r-observed-incumbent-stopped=processed 2",
  "r-observed-native-stopped=ran 1 1 1 0 | obs_observed_1 completed attempt 1; obs_observed_2 completed attempt 1; obs_observed_3 completed attempt 1; obs_observed_4 queued attempt 0",
  "r-observed-handed-back=processed 1 | obs_observed_1 completed attempt 1; obs_observed_2 completed attempt 1; obs_observed_3 completed attempt 1; obs_observed_4 completed attempt 1 | 4 facts on 4 streams | processed 4",
];
