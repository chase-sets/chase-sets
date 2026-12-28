import { expect, it } from "vitest";
import {
  createMultiContextTestPools,
  closeMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { createPostgresWorkerLeasePort } from "@chase-sets/platform-runtime/worker-lease";
import { key, runner } from "./search-projection-replay.test-support";
import { similarItemsReaderViewSql } from "./similar-items-reader-views";
import { discoverySuggestionReaderViewSql } from "./suggestion-reader-view";
import {
  configuration,
  setup,
  withProbe,
  leased,
  token,
  checkpoint,
  ledger,
  leaseName,
  tables,
} from "./search-native-runner-parity.test-support";

const config = configuration();
const context = {
  tenantId: "tnt_search_fixture",
  audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
} as EventStoreContext;

async function rows(db: PgQueryable) {
  // Include vectors, hashes, identity terms, redirects and the source timestamps.
  return (
    await db.query(
      tables
        .map((table) => `SELECT '${table}' AS kind, to_jsonb(t)::text AS value FROM ${table} t`)
        .join(" UNION ALL ") + " ORDER BY kind,value",
    )
  ).rows;
}

async function cursors(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,cascade_ordinal,cursor_id,completed FROM event_projection_cascade_progress ORDER BY event_id,cascade_ordinal",
    )
  ).rows;
}

it.skipIf(!config)(
  "hands the leased search projection between native and incumbent passes across a bounded cascade and quarantine",
  async () => {
    if (!config) throw new Error("missing search runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker);
      const { source, inc, native, control, otherControl } = fixture;
      const targets = [native, inc];
      const store = createPostgresEventStore({ pool: source });
      const append = async (streamId: string, type: string, payload: JsonObject = {}) => {
        const [event] = await store.appendToStream({
          streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + type, payload }],
        });
        return event!;
      };
      const ts = (db = inc, c = otherControl) =>
        leased(c, (ctx) => runner(db, source).runOnce({ ...ctx, settleIdleCheckpoints: true }));
      async function parity(position: number) {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await cursors(native)).toEqual(await cursors(inc));
        for (const db of targets) {
          expect(await checkpoint(db)).toMatchObject({ pos: String(position), marker: String(position) });
        }
      }
      async function fence(owner: string, position: number) {
        const current = await token(control);
        expect(await checkpoint(native)).toEqual({
          pos: String(position),
          marker: String(position),
          owner,
          token: String(current),
        });
        expect(
          (
            await native.query(
              "SELECT status,lease_owner_id,lease_fencing_token FROM event_subscription_applications WHERE projection_key=$1 AND global_position=$2",
              [key, position],
            )
          ).rows,
        ).toEqual([{ status: "applied", lease_owner_id: owner, lease_fencing_token: String(current) }]);
        return current;
      }

      await withProbe(config, fixture, async (probe, _recover, retry) => {
        const card = "catalog.item-card";
        await append("catalog.category-series", "category.created", { categoryId: "series", name: "Series" });
        await append("catalog.category-series", "category.published");
        await append(card, "catalog-item.created", { itemId: "card", title: "Amber" });
        await append(card, "catalog-item.category-assigned", { categoryId: "series" });
        await append(card, "catalog-item.published");
        await append("catalog.dimension-grade", "dimension.created", { dimensionId: "grade", name: "Grade" });
        await append("catalog.dimension-grade", "dimension.option-added", {
          optionId: "mint",
          label: "Mint",
          numericValue: 9.5,
        });
        await append("catalog.blueprint-print", "blueprint.created", { blueprintId: "print", name: "Print" });
        await append("catalog.blueprint-print", "blueprint.dimensions-set", {
          dimensionRules: [{ dimensionId: "grade", allowedOptionIds: ["mint"] }],
        });
        const first = Number(
          (await append(card, "catalog-item.blueprint-assigned", { blueprintId: "print" })).globalPosition,
        );
        expect(await probe(first, 10)).toBe("matched");
        expect((await ts()).processed).toBe(10);
        await parity(first);
        expect(await ledger(native)).toHaveLength(10);
        expect(
          (await native.query("SELECT title,status,category_names,dimension_filter_values FROM discovery_search_items"))
            .rows,
        ).toMatchObject([
          {
            title: "Amber",
            status: "active",
            category_names: ["Series"],
            dimension_filter_values: [{ numericValue: 9.5 }],
          },
        ]);
        const initialToken = await fence("search-native", first);

        const revised = Number(
          (await append(card, "catalog-item.display-identity-resolved", { catalogItemId: "card", title: "Jade" }))
            .globalPosition,
        );
        await ts(native, control);
        await ts();
        await parity(revised);
        const incumbentToken = await fence("search-incumbent", revised);
        expect(incumbentToken).toBeGreaterThan(initialToken);
        const changed = Number((await append(card, "catalog-item.tags-set", { tags: ["printed"] })).globalPosition);
        expect(await probe(changed, 1)).toBe("matched");
        await ts();
        await parity(changed);
        expect(await fence("search-native", changed)).toBeGreaterThan(incumbentToken);

        // An option revision that does not name the clauses keeps them; an empty list clears them.
        const clauses = [{ dimensionId: "form", optionIds: ["slab"] }, { dimensionId: "lang" }];
        for (const [revision, stored] of [
          [{ appliesWhen: clauses }, clauses],
          [{ appliesWhen: null }, clauses],
          [{}, clauses],
          [{ appliesWhen: [] }, []],
        ] as const) {
          const option = { optionId: "mint", label: "Mint", numericValue: 9.5, ...revision };
          const at = Number(
            (await append("catalog.dimension-grade", "dimension.option-revised", option)).globalPosition,
          );
          expect(await probe(at, 1)).toBe("matched");
          await ts();
          await parity(at);
          expect(
            (await native.query("SELECT applies_when FROM discovery_search_catalog_dimension_options")).rows,
          ).toEqual([{ applies_when: stored }]);
        }

        // Explicitly install a rebuilding marker with work waiting. The native
        // pass must neither drive the reset nor consume the pending fact.
        const before = await rows(native),
          claims = await ledger(native),
          old = await checkpoint(native);
        const pending = Number(
          (await append(card, "catalog-item.metadata-revised", { description: "Reprint" })).globalPosition,
        );
        await native.query("UPDATE event_projection_group_generations SET state='rebuilding',rebuilding_generation=2");
        expect(await probe(pending, 1)).toBe("generation refused");
        expect(
          (
            await native.query(
              "SELECT active_generation,rebuilding_generation,state FROM event_projection_group_generations",
            )
          ).rows,
        ).toEqual([{ active_generation: "1", rebuilding_generation: "2", state: "rebuilding" }]);
        expect(await rows(native)).toEqual(before);
        expect(await ledger(native)).toEqual(claims);
        expect(await checkpoint(native)).toEqual(old);
        await native.query("UPDATE event_projection_group_generations SET state='active',rebuilding_generation=NULL");

        const port = createPostgresWorkerLeasePort(control);
        const acquire = (ownerId: string) => port.acquireLease({ leaseName, ownerId, ttlMs: 20000 });
        const stale = await acquire("search-contender");
        if (!stale) throw new Error("missing contender lease");
        try {
          expect(await probe(pending, 1)).toBe("contended");
          expect(await checkpoint(native)).toEqual(old);
          expect(await ledger(native)).toEqual(claims);
        } finally {
          await port.releaseLease(stale);
        }
        const takeover = await acquire("search-takeover");
        if (!takeover) throw new Error("missing takeover lease");
        try {
          expect(BigInt(takeover.fencingToken)).toBeGreaterThan(BigInt(stale.fencingToken));
          expect(await port.renewLease(stale, 20000)).toBe(false);
          expect(await port.renewLease(takeover, 20000)).toBe(true);
        } finally {
          await port.releaseLease(takeover);
        }
        expect(await probe(pending, 1)).toBe("matched");
        await ts();
        await parity(pending);
        expect(await fence("search-native", pending)).toBeGreaterThan(BigInt(takeover.fencingToken));

        for (const db of targets) {
          await db.query(`INSERT INTO discovery_search_catalog_items(catalog_item_id,title,blueprint_id,updated_at)
            SELECT 'fan-'||lpad(n::text,3,'0'),'Fan','fan','2025-01-01T00:00:00Z' FROM generate_series(501,1,-1) n`);
        }
        const fan = await append("catalog.blueprint-fan", "blueprint.revised", { name: "Fan" });
        expect(await probe(pending, 500)).toBe("matched");
        expect((await ts()).processed).toBe(500);
        await parity(pending);
        for (const db of targets) {
          expect(await cursors(db)).toEqual([
            { projection_key: key, event_id: fan.eventId, cascade_ordinal: 0, cursor_id: "fan-500", completed: false },
          ]);
          expect(
            (await db.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [fan.eventId]))
              .rows,
          ).toEqual([{ status: "started" }]);
          expect(
            (await db.query("SELECT count(*)::int AS n FROM discovery_search_items WHERE blueprint_name='Fan'")).rows,
          ).toEqual([{ n: 500 }]);
        }
        const completed = Number(fan.globalPosition);
        expect(await probe(completed, 1)).toBe("matched");
        expect((await ts()).processed).toBe(1);
        await parity(completed);
        await fence("search-native", completed);
        expect(await cursors(native)).toEqual([]);
        expect(
          (await native.query("SELECT count(*)::int AS n FROM discovery_search_items WHERE blueprint_name='Fan'")).rows,
        ).toEqual([{ n: 501 }]);

        // Hand the lease over part-way through a 501-item cascade, in both
        // directions, on the native target: the writer that finishes must resume
        // from the other's saved cursor with the claim still started and the
        // checkpoint and marker pinned, and land where the incumbent-only target does.
        const fanOut = async (blueprint: string, name: string) => {
          for (const db of targets) {
            await db.query(
              `INSERT INTO discovery_search_catalog_items(catalog_item_id,title,blueprint_id,updated_at)
                SELECT $1::text||'-'||lpad(n::text,3,'0'),'Fan',$1::text,'2025-01-01T00:00:00Z' FROM generate_series(501,1,-1) n`,
              [blueprint],
            );
          }
          return append("catalog.blueprint-" + blueprint, "blueprint.revised", { name });
        };
        // Returns the starting writer's fencing token on the native target's claim.
        const midCascade = async (event: { eventId: string }, blueprint: string, pinned: number, owner: string) => {
          await parity(pinned);
          const claim = (
            await native.query<{ lease_owner_id: string; lease_fencing_token: string }>(
              "SELECT lease_owner_id,lease_fencing_token FROM event_subscription_applications WHERE event_id=$1",
              [event.eventId],
            )
          ).rows;
          expect(claim).toEqual([{ lease_owner_id: owner, lease_fencing_token: String(await token(control)) }]);
          for (const db of targets) {
            expect(await cursors(db)).toEqual([
              {
                projection_key: key,
                event_id: event.eventId,
                cascade_ordinal: 0,
                cursor_id: blueprint + "-500",
                completed: false,
              },
            ]);
            expect(
              (await db.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [event.eventId]))
                .rows,
            ).toEqual([{ status: "started" }]);
          }
          return BigInt(claim[0]!.lease_fencing_token);
        };
        const drained = async (name: string) => {
          for (const db of targets) {
            expect(await cursors(db)).toEqual([]);
            expect(
              (await db.query("SELECT count(*)::int AS n FROM discovery_search_items WHERE blueprint_name=$1", [name]))
                .rows,
            ).toEqual([{ n: 501 }]);
          }
        };

        // Incumbent first chunk, native completion.
        const toNative = await fanOut("fanb", "Fan B");
        expect((await ts(native, control)).processed).toBe(500);
        expect((await ts()).processed).toBe(500);
        const startedByIncumbent = await midCascade(toNative, "fanb", completed, "search-incumbent");
        const toNativePosition = Number(toNative.globalPosition);
        expect(await probe(toNativePosition, 1)).toBe("matched");
        expect((await ts()).processed).toBe(1);
        await parity(toNativePosition);
        expect(BigInt(await fence("search-native", toNativePosition))).toBeGreaterThan(startedByIncumbent);
        await drained("Fan B");

        // Native first chunk, incumbent completion.
        const toIncumbent = await fanOut("fanc", "Fan C");
        expect(await probe(toNativePosition, 500)).toBe("matched");
        expect((await ts()).processed).toBe(500);
        const startedByNative = await midCascade(toIncumbent, "fanc", toNativePosition, "search-native");
        const toIncumbentPosition = Number(toIncumbent.globalPosition);
        expect((await ts(native, control)).processed).toBe(1);
        expect((await ts()).processed).toBe(1);
        await parity(toIncumbentPosition);
        expect(BigInt(await fence("search-incumbent", toIncumbentPosition))).toBeGreaterThan(startedByNative);
        await drained("Fan C");

        // A page that mixes ordinary events with two 501-item cascades. A
        // native pass refreshes at most one cascade budget, and the shared page
        // refreshes nothing, so no chunk is refreshed twice (the sequence counts
        // every document write, including rolled-back ones; the market-signal
        // update after each one sets no updated_at). The incumbent spends a
        // budget per event. Both land on the same rows, ledger and cursors.
        for (const db of targets) {
          await db.query(`CREATE SEQUENCE mix_refreshes;
            CREATE FUNCTION count_mix_refresh() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
              BEGIN PERFORM nextval('mix_refreshes'); RETURN NEW; END $$;
            CREATE TRIGGER count_mix_refresh AFTER INSERT OR UPDATE OF updated_at ON discovery_search_items
              FOR EACH ROW WHEN (NEW.blueprint_name LIKE 'Mix %') EXECUTE FUNCTION count_mix_refresh()`);
        }
        const refreshes = async () => {
          const [row] = (
            await native.query<{ last_value: string; is_called: boolean }>(
              "SELECT last_value,is_called FROM mix_refreshes",
            )
          ).rows;
          return row!.is_called ? Number(row!.last_value) : 0;
        };
        const revise = async (description: string) =>
          Number((await append(card, "catalog-item.metadata-revised", { description })).globalPosition);
        const mixFirst = await revise("Mix one");
        const mixD = await fanOut("mixd", "Mix D");
        const mixSecond = await revise("Mix two");
        const mixE = await fanOut("mixe", "Mix E");
        const mixTail = await revise("Mix three");
        expect(await probe(mixFirst, 501)).toBe("matched");
        expect(await refreshes()).toBe(500);
        expect(await probe(mixSecond, 3)).toBe("matched");
        expect(await refreshes()).toBe(501);
        expect(await cursors(native)).toEqual([
          { projection_key: key, event_id: mixE.eventId, cascade_ordinal: 0, cursor_id: null, completed: false },
        ]);
        expect(await probe(mixSecond, 500)).toBe("matched");
        expect(await refreshes()).toBe(1001);
        expect(await probe(mixTail, 2)).toBe("matched");
        expect(await refreshes()).toBe(1002);
        expect(await cursors(native)).toEqual([]);
        for (let pass = 0; pass < 4 && Number((await checkpoint(inc)).pos) < mixTail; pass++) await ts();
        await parity(mixTail);
        expect(BigInt(await fence("search-native", mixTail))).toBeGreaterThan(0n);
        await drained("Mix D");
        await drained("Mix E");
        expect(Number(mixD.globalPosition)).toBeLessThan(mixSecond);

        for (const db of targets) {
          await db.query(`CREATE FUNCTION reject_document() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.catalog_item_id='invalid' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='fixture constraint'; END IF;
              IF NEW.catalog_item_id='overflow' THEN RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='fixture overflow'; END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER reject_document BEFORE INSERT ON discovery_search_items FOR EACH ROW EXECUTE FUNCTION reject_document()`);
        }
        const poisoned = [];
        for (const id of ["invalid", "overflow"]) {
          const event = await append("catalog.item-" + id, "catalog-item.created", { itemId: id, title: id });
          poisoned.push({ global_position: event.globalPosition, state: "blocked", failure_kind: "poison" });
          await append("catalog.item-" + id, "catalog-item.published");
        }
        const independent = await append("catalog.item-independent", "catalog-item.created", {
          itemId: "independent",
          title: "Independent",
        });
        const tail = Number((await append("catalog.unrelated-fixture", "unrelated.fact")).globalPosition);
        expect(tail).toBe(Number(independent.globalPosition) + 1);
        expect(await probe(tail, 5)).toBe("matched");
        expect((await ts()).processed).toBe(5);
        await parity(tail);
        for (const db of targets) {
          expect(
            (
              await db.query(
                "SELECT global_position,state,failure_kind FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
                [key],
              )
            ).rows,
          ).toEqual(poisoned);
          expect(
            (
              await db.query(
                "SELECT stream_id,state,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
                [key],
              )
            ).rows,
          ).toEqual([
            { stream_id: "catalog.item-invalid", state: "blocked", deferred_event_count: 1 },
            { stream_id: "catalog.item-overflow", state: "blocked", deferred_event_count: 1 },
          ]);
          expect(
            (
              await db.query(
                "SELECT catalog_item_id FROM discovery_search_catalog_items WHERE catalog_item_id IN ('independent','invalid','overflow')",
              )
            ).rows,
          ).toEqual([{ catalog_item_id: "independent" }]);
          expect(
            (await db.query("SELECT title FROM discovery_search_items WHERE catalog_item_id='independent'")).rows,
          ).toEqual([{ title: "Independent" }]);
        }
        const finalRows = await rows(native),
          finalLedger = await ledger(native);
        expect(await probe(tail, 0)).toBe("matched");
        expect((await ts()).processed).toBe(0);
        await parity(tail);
        expect(await rows(native)).toEqual(finalRows);
        expect(await ledger(native)).toEqual(finalLedger);
        expect(await cursors(native)).toEqual([]);

        // An operator's retry, natively and in TypeScript, lands on the same rows,
        // ledger and blocked-stream state: a stream whose handler still rejects
        // stays quarantined, and one whose fault is fixed is reapplied in order and
        // resolved. Neither moves the checkpoint.
        const blockedState = async (db: PgQueryable) => ({
          streams: (
            await db.query(
              "SELECT stream_id,state,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
              [key],
            )
          ).rows,
          poison: (
            await db.query(
              "SELECT event_id,global_position,state,failure_kind,retry_count,resolved_at IS NOT NULL AS resolved FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
              [key],
            )
          ).rows,
        });
        const retryBoth = async (stream: string) => {
          const reply = await retry(stream);
          const incumbent = await leased(otherControl, (ctx) => runner(inc, source).retryBlockedStream(stream, ctx));
          const word =
            incumbent.state === "still-blocked"
              ? "poison"
              : incumbent.state === "resolved"
                ? "resolved"
                : incumbent.state;
          expect(reply).toBe(`${word} ${incumbent.inspectedEvents} ${incumbent.appliedEvents}`);
          expect(await rows(native)).toEqual(await rows(inc));
          expect(await ledger(native)).toEqual(await ledger(inc));
          expect(await blockedState(native)).toEqual(await blockedState(inc));
          for (const db of targets)
            expect(await checkpoint(db)).toMatchObject({ pos: String(tail), marker: String(tail) });
          return reply;
        };
        // The runner records its own rejection message, not the fixture's, so
        // messages are left out of the comparison.
        expect(await retryBoth("catalog.item-overflow")).toBe("poison 1 0");
        for (const db of targets)
          await db.query(`CREATE OR REPLACE FUNCTION reject_document() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.catalog_item_id='overflow' THEN RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='fixture overflow'; END IF;
              RETURN NEW;
            END $$`);
        expect(await retryBoth("catalog.item-invalid")).toBe("resolved 2 2");
        expect(await retryBoth("catalog.item-invalid")).toBe("already-resolved 0 0");
        for (const db of targets) {
          expect(
            (await db.query("SELECT title FROM discovery_search_items WHERE catalog_item_id='invalid'")).rows,
          ).toEqual([{ title: "invalid" }]);
          expect((await blockedState(db)).streams.map((row) => [row.stream_id, row.state])).toEqual([
            ["catalog.item-invalid", "resolved"],
            ["catalog.item-overflow", "blocked"],
          ]);
        }
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

it.skipIf(!config)(
  "recovers the search group natively after a revision change and a crash, landing on the incumbent's rows",
  async () => {
    if (!config) throw new Error("missing search runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker);
      const { source, inc, native, otherControl } = fixture;
      // Recovery authority, as the production host role has it: it owns the
      // index tables it rebuilds and swaps, may create the shadow tables, and
      // starts and completes generations.
      await native.query(`GRANT INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO search_target_writer;
        GRANT CREATE ON SCHEMA search_native TO search_target_writer;
        ALTER TABLE discovery_search_items OWNER TO search_target_writer;
        ALTER TABLE discovery_search_item_identity_terms OWNER TO search_target_writer`);
      const store = createPostgresEventStore({ pool: source });
      const append = async (streamId: string, type: string, payload: JsonObject = {}) => {
        const [event] = await store.appendToStream({
          streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + type, payload }],
        });
        return event!;
      };
      const ts = () =>
        leased(otherControl, (ctx) => runner(inc, source).runOnce({ ...ctx, settleIdleCheckpoints: true }));
      const generation = async () =>
        (
          await native.query(
            "SELECT active_generation,previous_generation,rebuilding_generation,state,COALESCE(previous_generation_retain_until - cutover_at = interval '7 days', false) AS retained FROM event_projection_group_generations",
          )
        ).rows;
      const revision = async () =>
        (await native.query("SELECT projection_revision FROM event_projection_group_revisions")).rows;
      const index = async () =>
        (await native.query<{ oid: string }>("SELECT 'discovery_search_items'::regclass::oid::text AS oid")).rows[0]!
          .oid;
      async function parity(position: number) {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await cursors(native)).toEqual([]);
        expect(await checkpoint(native)).toMatchObject({ pos: String(position), marker: String(position) });
      }

      await withProbe(config, fixture, async (probe, recover) => {
        // Steps until the host reports the group recovered; returns their names.
        const recoverAll = async () => {
          const steps: string[] = [];
          for (let i = 0; i < 10; i++) {
            const step = await recover();
            steps.push(step);
            if (step !== "reset" && step !== "replayed") return steps;
          }
          throw new Error("search recovery did not finish: " + steps.join(","));
        };
        await append("catalog.category-series", "category.created", { categoryId: "series", name: "Series" });
        await append("catalog.category-series", "category.published");
        await append("catalog.dimension-grade", "dimension.created", { dimensionId: "grade", name: "Grade" });
        await append("catalog.dimension-grade", "dimension.option-added", {
          optionId: "mint",
          label: "Mint",
          numericValue: 9.5,
        });
        await append("catalog.blueprint-print", "blueprint.created", { blueprintId: "print", name: "Print" });
        await append("catalog.blueprint-print", "blueprint.dimensions-set", {
          dimensionRules: [{ dimensionId: "grade", allowedOptionIds: ["mint"] }],
        });
        for (const [id, title] of [
          ["amber", "Amber"],
          ["jade", "Jade"],
          ["onyx", "Onyx"],
        ] as const) {
          const stream = "catalog.item-" + id;
          await append(stream, "catalog-item.created", { itemId: id, title });
          await append(stream, "catalog-item.category-assigned", { categoryId: "series" });
          await append(stream, "catalog-item.blueprint-assigned", { blueprintId: "print" });
          await append(stream, "catalog-item.published");
        }
        await append("catalog.item-onyx", "catalog-item.tags-set", { tags: ["printed"] });
        const head = Number((await append("catalog.item-onyx", "catalog-item.archived")).globalPosition);
        expect(await probe(head, head)).toBe("matched");
        expect((await ts()).processed).toBe(head);
        await parity(head);
        expect(await recover()).toBe("current");
        expect(await generation()).toEqual([
          {
            active_generation: "1",
            previous_generation: null,
            rebuilding_generation: null,
            state: "active",
            retained: false,
          },
        ]);

        // A revision change this build introduces: the reset rebuilds the index
        // from the intact mirrors into a shadow table and swaps it in, then the
        // replay refills it in place and the generation cuts over.
        await native.query("UPDATE event_projection_group_revisions SET projection_revision=1");
        expect(await probe(head, 0)).toBe("generation refused");
        const live = await index();
        expect(await recoverAll()).toEqual(["reset", "completed"]);
        expect(await index()).not.toBe(live);
        await parity(head);
        expect(await checkpoint(native)).toMatchObject({ owner: "native-search-recovery" });
        expect(await generation()).toEqual([
          {
            active_generation: "2",
            previous_generation: "1",
            rebuilding_generation: null,
            state: "active",
            retained: true,
          },
        ]);
        expect(await revision()).toEqual([{ projection_revision: 2 }]);

        // A crash truncates the unlogged mirrors and the recovery marker but
        // keeps the logged checkpoint: passes refuse until the host has reset
        // and replayed the group.
        const crashed = await index();
        await native.query(`TRUNCATE discovery_search_catalog_blueprint_dimensions, discovery_search_catalog_blueprints,
          discovery_search_catalog_categories, discovery_search_catalog_dimension_options, discovery_search_catalog_dimensions,
          discovery_search_catalog_fields, discovery_search_catalog_items, discovery_search_catalog_reference_records,
          discovery_search_product_contents, event_projection_recovery_markers`);
        expect(await probe(head, 0)).toBe("pass refused");
        expect(await recoverAll()).toEqual(["reset", "completed"]);
        expect(await index()).not.toBe(crashed);
        await parity(head);
        expect(await generation()).toEqual([
          {
            active_generation: "3",
            previous_generation: "2",
            rebuilding_generation: null,
            state: "active",
            retained: true,
          },
        ]);

        // Healthy again: a step reports the group current, and passes resume.
        expect(await recover()).toBe("current");
        expect(await generation()).toEqual([
          {
            active_generation: "3",
            previous_generation: "2",
            rebuilding_generation: null,
            state: "active",
            retained: true,
          },
        ]);
        // An operator's rebuild resets even this current group, and later steps
        // replay it into a fresh index.
        const healthy = await index();
        expect(await recover(true)).toBe("reset");
        expect(await recoverAll()).toEqual(["completed"]);
        expect(await index()).not.toBe(healthy);
        await parity(head);
        expect(await generation()).toEqual([
          {
            active_generation: "4",
            previous_generation: "3",
            rebuilding_generation: null,
            state: "active",
            retained: true,
          },
        ]);
        const next = Number(
          (await append("catalog.item-jade", "catalog-item.metadata-revised", { description: "Reprint" }))
            .globalPosition,
        );
        expect(await probe(next, 1)).toBe("matched");
        expect((await ts()).processed).toBe(1);
        await parity(next);
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

it.skipIf(!config)(
  "rebinds the public reader views to the swapped index when it resets the search group natively",
  async () => {
    if (!config) throw new Error("missing search runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      // The native target lives in public, as in a deployed Discovery database, beside the
      // reader views an operator installs there.
      const fixture = await setup(pools.admin, config.marker, "public");
      const { source, inc, native, otherControl } = fixture;
      // The deployed host role owns the index tables it swaps and the views over them, and the
      // reader holds SELECT on the views only.
      await native.query(`GRANT INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO search_target_writer;
        GRANT CREATE ON SCHEMA public TO search_target_writer;
        ALTER TABLE discovery_search_items OWNER TO search_target_writer;
        ALTER TABLE discovery_search_item_identity_terms OWNER TO search_target_writer`);
      await pools.admin.query(`CREATE ROLE search_view_reader NOLOGIN;
        SET ROLE search_target_writer;
        ${discoverySuggestionReaderViewSql.replace("CREATE OR REPLACE VIEW", "CREATE VIEW")};
        ${similarItemsReaderViewSql.replace("CREATE OR REPLACE VIEW", "CREATE VIEW")};
        GRANT SELECT ON public.discovery_suggestion_items, public.discovery_similar_items_reader TO search_view_reader;
        RESET ROLE`);
      const store = createPostgresEventStore({ pool: source });
      const append = async (streamId: string, type: string, payload: JsonObject = {}) => {
        const [event] = await store.appendToStream({
          streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + type, payload }],
        });
        return event!;
      };
      const index = async () =>
        (await native.query<{ oid: string }>("SELECT 'public.discovery_search_items'::regclass::oid::text AS oid"))
          .rows[0]!.oid;
      // Which table each view reads, its owner and its grants.
      const views = async () =>
        (
          await pools.admin.query(
            `SELECT v.relname AS view, pg_get_userbyid(v.relowner) AS owner, v.relacl::text AS acl,
               array_agg(DISTINCT d.refobjid::text) FILTER (WHERE d.refobjid <> v.oid) AS reads
             FROM pg_class v
             JOIN pg_rewrite r ON r.ev_class = v.oid
             JOIN pg_depend d ON d.objid = r.oid AND d.classid = 'pg_rewrite'::regclass
               AND d.refclassid = 'pg_class'::regclass
             WHERE v.relname IN ('discovery_suggestion_items','discovery_similar_items_reader')
               AND v.relnamespace = 'public'::regnamespace
             GROUP BY v.oid ORDER BY v.relname`,
          )
        ).rows as { view: string; owner: string; acl: string; reads: string[] }[];
      // What the reader sees through each view.
      const seen = async () => {
        const client = await pools.admin.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE search_view_reader");
          const suggestions = await client.query(
            "SELECT catalog_item_id,title,set_code FROM public.discovery_suggestion_items ORDER BY catalog_item_id NULLS LAST,set_code",
          );
          const similar = await client.query(
            "SELECT catalog_item_id,slug,title FROM public.discovery_similar_items_reader ORDER BY catalog_item_id",
          );
          await client.query("ROLLBACK");
          return { suggestions: suggestions.rows, similar: similar.rows };
        } finally {
          client.release();
        }
      };

      await withProbe(config, fixture, async (probe, recover) => {
        await append("catalog.category-series", "category.created", { categoryId: "series", name: "Series" });
        await append("catalog.category-series", "category.published");
        for (const [id, title] of [
          ["amber", "Amber"],
          ["jade", "Jade"],
          ["onyx", "Onyx"],
        ] as const) {
          const stream = "catalog.item-" + id;
          await append(stream, "catalog-item.created", { itemId: id, title });
          await append(stream, "catalog-item.category-assigned", { categoryId: "series" });
          await append(stream, "catalog-item.published");
        }
        const head = Number((await append("catalog.item-onyx", "catalog-item.archived")).globalPosition);
        expect(await probe(head, head)).toBe("matched");
        expect(
          (await leased(otherControl, (ctx) => runner(inc, source).runOnce({ ...ctx, settleIdleCheckpoints: true })))
            .processed,
        ).toBe(head);
        expect(await rows(native)).toEqual(await rows(inc));

        const live = await index();
        const before = await views();
        expect(before.map(({ view, reads }) => [view, reads])).toEqual([
          ["discovery_similar_items_reader", [live]],
          ["discovery_suggestion_items", [live]],
        ]);
        const visible = await seen();
        expect(visible.similar.map((row) => row.catalog_item_id)).toEqual(["amber", "jade"]);
        expect(visible.suggestions.map((row) => row.catalog_item_id)).toEqual(["amber", "jade"]);

        // A revision change this build introduces resets the group: the host rebuilds the index
        // into a shadow table, swaps it in and rebinds both views to it in the same transaction.
        await native.query("UPDATE event_projection_group_revisions SET projection_revision=1");
        expect(await recover()).toBe("reset");
        const swapped = await index();
        expect(swapped).not.toBe(live);
        const after = await views();
        expect(after.map(({ view, reads }) => [view, reads])).toEqual([
          ["discovery_similar_items_reader", [swapped]],
          ["discovery_suggestion_items", [swapped]],
        ]);
        // Owner and grants survive the rebind.
        expect(after.map(({ view, owner, acl }) => ({ view, owner, acl }))).toEqual(
          before.map(({ view, owner, acl }) => ({ view, owner, acl })),
        );
        expect(await seen()).toEqual(visible);
        expect(await recover()).toBe("completed");
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await seen()).toEqual(visible);
        expect(await checkpoint(native)).toMatchObject({ pos: String(head), owner: "native-search-recovery" });
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
