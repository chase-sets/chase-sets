import { expect, it, vi } from "vitest";
import {
  createMultiContextTestPools,
  closeMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { createPostgresWorkerLeasePort } from "@chase-sets/platform-runtime/worker-lease";
import { key, runner } from "./search-projection-replay.test-support";
import { refreshSearchIndexMarketSignals } from "./market-signals";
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
        expect.soft(await refreshes()).toBe(500);
        expect(await probe(mixSecond, 3)).toBe("matched");
        expect.soft(await refreshes()).toBe(501);
        expect(await cursors(native)).toEqual([
          { projection_key: key, event_id: mixE.eventId, cascade_ordinal: 0, cursor_id: null, completed: false },
        ]);
        expect(await probe(mixSecond, 500)).toBe("matched");
        expect.soft(await refreshes()).toBe(1001);
        expect(await probe(mixTail, 2)).toBe("matched");
        expect.soft(await refreshes()).toBe(1002);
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

// 520 items whose shared records, contents, statuses and Categories differ, so that a slice mixes
// every way one of its items can be refreshed. Their IDs sort in the order of n.
const fanOutMirrors = `
  INSERT INTO discovery_search_catalog_fields(field_id,key,name,value_type,filterable,searchable,updated_at) VALUES
    ('number','card-number','Number','text',true,true,timestamptz '2025-01-01T00:00:00Z'),('set','set','Set','reference',true,true,timestamptz '2025-01-01T00:00:00Z'),
    ('hidden','hidden','Hidden','text',false,true,timestamptz '2025-01-01T00:00:00Z');
  INSERT INTO discovery_search_catalog_reference_records(reference_record_id,type_key,key,name,attributes,relationships,status,updated_at)
    SELECT 'set-'||n,'set','set-'||n,'Set '||n,jsonb_build_object('code','S'||n),
      jsonb_build_array(jsonb_build_object('relationshipType','series','referenceId','series-'||n%3)),'active',timestamptz '2025-01-01T00:00:00Z' FROM generate_series(0,11) n
    UNION ALL SELECT 'series-'||n,'series','series-'||n,'Series '||n,'{}','[{"relationshipType":"game","referenceId":"game"}]','active',timestamptz '2025-01-01T00:00:00Z' FROM generate_series(0,2) n
    UNION ALL SELECT 'game','game','game','Game','{}','[{"relationshipType":"maker","referenceId":"maker"}]','active',timestamptz '2025-01-01T00:00:00Z'
    UNION ALL SELECT 'maker','maker','maker','Maker','{}','[{"relationshipType":"owner","referenceId":"owner"}]','active',timestamptz '2025-01-01T00:00:00Z'
    UNION ALL SELECT 'owner','owner','owner','Owner','{}','[{"relationshipType":"far","referenceId":"far"}]','active',timestamptz '2025-01-01T00:00:00Z'
    UNION ALL SELECT 'far','far','far','Too far','{}','[]','active',timestamptz '2025-01-01T00:00:00Z';
  INSERT INTO discovery_search_catalog_blueprints(blueprint_id,name,updated_at) VALUES ('print','Print',timestamptz '2025-01-01T00:00:00Z'),('case','Case',timestamptz '2025-01-01T00:00:00Z');
  INSERT INTO discovery_search_catalog_dimensions(dimension_id,name,value_kind,updated_at) VALUES ('grade','Grade','ordered',timestamptz '2025-01-01T00:00:00Z'),('finish','Finish','unordered',timestamptz '2025-01-01T00:00:00Z');
  INSERT INTO discovery_search_catalog_dimension_options(option_id,dimension_id,code,label,display_order,numeric_value,status,updated_at) VALUES
    ('mint','grade','mint','Mint',1,9.5,'active',timestamptz '2025-01-01T00:00:00Z'),('good','grade','good','Good',2,5,'active',timestamptz '2025-01-01T00:00:00Z'),
    ('foil','finish','foil','Foil',1,NULL,'active',timestamptz '2025-01-01T00:00:00Z'),('gone','finish','gone','Gone',2,NULL,'archived',timestamptz '2025-01-01T00:00:00Z');
  INSERT INTO discovery_search_catalog_blueprint_dimensions(blueprint_id,dimension_id,allowed_option_ids,display_order,updated_at) VALUES
    ('print','grade','["good","mint"]',2,timestamptz '2025-01-01T00:00:00Z'),('print','finish','["gone","foil"]',1,timestamptz '2025-01-01T00:00:00Z'),('case','grade','["mint"]',1,timestamptz '2025-01-01T00:00:00Z');
  INSERT INTO discovery_search_catalog_items(catalog_item_id,slug,title,title_i18n,subtitle,description,blueprint_id,status,category_ids,tags,field_values,updated_at)
    SELECT 'many-'||lpad(n::text,3,'0'),'many-'||n,'Card '||md5(n::text),
      jsonb_build_object('defaultLocale','en','values',jsonb_build_object('en','Card '||md5(n::text),'de','Karte '||n)),
      CASE WHEN n%4=0 THEN NULL ELSE 'Part '||n END,'Text "'||n||'" \\ '||repeat('long ',n%9),
      CASE WHEN n<=505 THEN 'print' WHEN n<=515 THEN 'case' WHEN n<=518 THEN '' END,
      CASE n%50 WHEN 0 THEN 'draft' WHEN 1 THEN 'archived' ELSE 'active' END,
      CASE n%50 WHEN 2 THEN '["series","series"]' WHEN 3 THEN '["unknown","other","series"]' ELSE '["series"]' END::jsonb,
      jsonb_build_array('tag-'||n%5),
      jsonb_build_array(jsonb_build_object('fieldId','set','value',jsonb_build_object('referenceId',CASE WHEN n%60=7 THEN 'absent' ELSE 'set-'||n%12 END)),
        jsonb_build_object('fieldId','number','value',(n%30)||'/30'),jsonb_build_object('fieldId','hidden','value','quiet '||n))
        || CASE WHEN n%60=7 THEN '[{"fieldId":"hidden","value":{"referenceId":"series-1"}}]' ELSE '[]' END::jsonb,
      '2025-01-01T00:00:00.123Z'::timestamptz + CASE WHEN n%7=0 THEN interval '456 microseconds' ELSE interval '0' END
    FROM generate_series(520,1,-1) n;
  INSERT INTO discovery_search_product_contents(line_id,container_catalog_item_id,contained_catalog_item_id,content_type_id,content_type_search_weight,
      content_search_text,content_search_text_simple,search_text,search_text_simple,updated_at)
    SELECT 'line-'||n||'-'||part,'many-'||lpad(n::text,3,'0'),'inside-'||part,'insert',0.2,'part '||part||' of '||n,'part '||part,
      to_tsvector('english','part'),to_tsvector('simple','part'),timestamptz '2025-01-01T00:00:00Z'
    FROM generate_series(4,520,50) n, unnest(ARRAY[3,1,2]) part;`;

it.skipIf(!config)(
  "refreshes a fan-out's items together, or none when they show nothing new, and lands on the incumbent's rows",
  async () => {
    if (!config) throw new Error("missing search runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker);
      const { source, inc, native, control, otherControl } = fixture;
      const targets = [native, inc];
      const everywhere = async (sql: string) => {
        for (const db of targets) await db.query(sql);
      };
      const store = createPostgresEventStore({ pool: source });
      const append = async (streamId: string, type: string, payload: JsonObject = {}) => {
        const [event] = await store.appendToStream({
          streamId: "catalog." + streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + type, payload }],
        });
        return event!;
      };
      const blocked = async (db: PgQueryable) =>
        (
          await db.query(
            "SELECT stream_id,state,first_blocked_global_position,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
            [key],
          )
        ).rows;
      const same = async () => {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await blocked(native)).toEqual(await blocked(inc));
      };

      await withProbe(config, fixture, async (probe, _recover, retry) => {
        // One incumbent pass, then a native one that has to report the same.
        const pass = async () => {
          const { processed, lastGlobalPosition } = await leased(otherControl, (ctx) =>
            runner(inc, source).runOnce({ ...ctx, settleIdleCheckpoints: true }),
          );
          expect(await probe(Number(lastGlobalPosition), processed)).toBe("matched");
          await same();
          expect(await cursors(native)).toEqual(await cursors(inc));
          return processed;
        };
        const shown = async () =>
          (await native.query<{ n: number }>("SELECT count(*)::int AS n FROM discovery_search_items")).rows[0]!.n;

        await append("category-series", "category.created", { categoryId: "series", name: "Series" });
        await append("category-other", "category.created", { categoryId: "other", name: "Other" });
        await append("category-other", "category.published");
        expect(await pass()).toBe(3);
        await everywhere(fanOutMirrors);

        // Publishing the Category fills the empty index, while the market projection still
        // holds an uncommitted listing of an item that has no row to put it on yet.
        const listed = `
          INSERT INTO discovery_market_accounts(account_id,status) VALUES ('early','active');
          INSERT INTO discovery_market_listings(listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,
              listing_stream_version,quantity_cap,supply_total_quantity,active_held_quantity,product_measure_snapshot,status)
            VALUES ('early','early','early','many-003','product','4.25','USD',1,3,2,0,'{}','active')`;
        await inc.query(listed);
        await append("category-series", "category.published");
        const market = await native.connect();
        try {
          await market.query("BEGIN");
          await market.query(listed);
          await refreshSearchIndexMarketSignals(market, "many-003");
          const filled = pass();
          await vi.waitFor(
            async () =>
              expect(
                (await native.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rows,
              ).toHaveLength(1),
            { timeout: 60_000, interval: 50 },
          );
          await market.query("COMMIT");
          expect(await filled).toBe(500);
        } finally {
          market.release();
        }
        expect(
          (
            await native.query(
              "SELECT lowest_price_amount::text,visible_quantity FROM discovery_search_items WHERE catalog_item_id='many-003'",
            )
          ).rows,
        ).toEqual([{ lowest_price_amount: "4.25", visible_quantity: 2 }]);
        expect(await cursors(native)).toMatchObject([{ cursor_id: "many-500", completed: false }]);
        expect(await pass()).toBe(1);
        expect(await shown()).toBe(509);

        // From here the rows have embeddings to keep or drop, listings to count, and a few
        // items that left the index since.
        await everywhere(`
          UPDATE discovery_search_items SET search_embedding=array_fill(0.25::real,ARRAY[1024])::halfvec(1024),
            embedding_model='fixture',embedding_updated_at='2025-01-01T00:00:00Z';
          INSERT INTO discovery_search_item_identity_terms(catalog_item_id,term) VALUES ('many-010','stale'),('many-500','stale');
          INSERT INTO discovery_market_accounts(account_id,status) VALUES ('open','active'),('shut','suspended');
          INSERT INTO discovery_market_listings(listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,
              listing_stream_version,quantity_cap,supply_total_quantity,active_held_quantity,product_measure_snapshot,status)
            SELECT 'listing-'||n||'-'||copy,CASE WHEN n%30=0 THEN 'shut' ELSE 'open' END,'stock-'||n||'-'||copy,'many-'||lpad(n::text,3,'0'),'product',
              (n+copy)::text||'.50',CASE WHEN n%40=0 AND copy=2 THEN 'EUR' ELSE 'USD' END,1,3,copy,0,'{}','active'
            FROM generate_series(10,520,10) n, generate_series(1,2) copy;
          UPDATE discovery_search_catalog_items SET status='archived' WHERE catalog_item_id IN ('many-020','many-444')`);

        const reference = { typeKey: "game", key: "game", name: "Game two", relationships: [] };
        const behavior = { filterable: true, searchable: true };
        for (const [stream, type, payload, last] of [
          ["blueprint-print", "blueprint.revised", { name: "Reprint" }, 1],
          ["field-set", "field.configured", { key: "set", name: "Edition", valueType: "reference", behavior }, 1],
          ["reference-record-game", "reference-record.revised", reference, 1],
          ["category-series", "category.revised", { name: "Renamed" }, 1],
          ["category-series", "category.deprecated", {}, 1],
          ["category-series", "category.published", {}, 1],
        ] as const) {
          await append(stream, type, payload);
          expect(await pass()).toBe(500);
          expect(await pass()).toBe(last);
          expect(await cursors(native)).toEqual([]);
        }
        expect(await shown()).toBe(507);

        const drained = async (last: string, db = inc, c = otherControl) => {
          for (let i = 0; i < 30; i++) {
            const { lastGlobalPosition } = await leased(c, (ctx) =>
              runner(db, source).runOnce({ ...ctx, settleIdleCheckpoints: true }),
            );
            if (String(lastGlobalPosition) === last) return;
          }
          throw new Error("the incumbent did not finish");
        };
        const versions = async () =>
          (await native.query("SELECT catalog_item_id,xmin::text FROM discovery_search_items ORDER BY 1")).rows;
        // What changes only an item's list of options: the native runner writes the rows whose
        // list changes, and the incumbent every row again.
        type Event = readonly [stream: string, type: string, payload: JsonObject];
        const relisted = async (events: readonly Event[]) => {
          const before = new Map((await versions()).map((row) => [row.catalog_item_id, row.xmin]));
          let last = "";
          for (const event of events) last = String((await append(...event)).globalPosition);
          expect(await probe(Number(last), events.length)).toBe("matched");
          const written = (await versions()).filter((row) => before.get(row.catalog_item_id) !== row.xmin).length;
          await drained(last);
          await same();
          expect(await cursors(native)).toEqual([]);
          return written;
        };
        const gold = { optionId: "mint", label: "Gem", numericValue: 10 };
        expect(await relisted([["dimension-grade", "dimension.option-revised", gold]])).toBe(502);
        // One currency has a lowest price, two have only a quantity.
        for (const priced of ["IS NULL", "IS NOT NULL"])
          expect(
            (
              await native.query(
                `SELECT FROM discovery_search_items WHERE visible_quantity=3 AND lowest_price_amount ${priced} LIMIT 1`,
              )
            ).rows,
          ).toHaveLength(1);

        // An item the database refuses, in the middle of the first slice: the event is
        // quarantined and no other item of the slice keeps its new row.
        await everywhere(`CREATE TABLE refused(catalog_item_id text); INSERT INTO refused VALUES ('many-250');
          CREATE FUNCTION refuse_document() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
            BEGIN
              IF EXISTS (SELECT FROM refused WHERE catalog_item_id=NEW.catalog_item_id) THEN
                RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='fixture overflow';
              END IF;
              RETURN NEW;
            END $$;
          CREATE TRIGGER refuse_document BEFORE INSERT ON discovery_search_items FOR EACH ROW EXECUTE FUNCTION refuse_document()`);
        const named = async (name: string) =>
          (
            await native.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_search_items WHERE category_names ? $1",
              [name],
            )
          ).rows[0]!.n;
        await append("category-series", "category.revised", { name: "Refused" });
        await pass();
        expect(await blocked(native)).toMatchObject([{ stream_id: "catalog.category-series", state: "blocked" }]);
        expect(await named("Refused")).toBe(0);
        const retryBoth = async () => {
          let reply = await retry("catalog.category-series");
          for (let i = 0; reply.startsWith("cascade") && i < 9; i++) reply = await retry("catalog.category-series");
          const incumbent = await leased(otherControl, (ctx) =>
            runner(inc, source).retryBlockedStream("catalog.category-series", ctx),
          );
          expect(reply.split(" ")[0]).toBe(incumbent.state);
          await same();
        };
        await everywhere("DELETE FROM refused");
        await retryBoth();
        expect(await named("Refused")).toBe(507);

        // The refusal in the last slice: the first one stands, and a retry finishes the rest.
        await everywhere("INSERT INTO refused VALUES ('many-510')");
        await append("category-series", "category.revised", { name: "Halved" });
        expect(await pass()).toBe(500);
        await pass();
        expect(await blocked(native)).toMatchObject([{ stream_id: "catalog.category-series", state: "blocked" }]);
        const first = await named("Halved");
        expect(first).toBeGreaterThan(0);
        expect(first).toBeLessThan(507);
        await append("category-series", "category.revised", { name: "Halved", description: "Later" });
        await pass();
        await everywhere("DELETE FROM refused");
        await retryBoth();
        expect(await named("Halved")).toBe(507);

        // Nothing an item shows changes: the native pass finishes the event at once, where
        // the incumbent writes every row again as it is.
        const gem = { optionId: "mint", label: "Gem", numericValue: 10 };
        const clauses = [{ dimensionId: "finish", optionIds: ["foil"] }];
        for (const [stream, type, payload] of [
          ["category-series", "category.revised", { name: "Halved", description: "Only this" }],
          ["category-series", "category.published", {}],
          ["blueprint-print", "blueprint.revised", { name: "Reprint", description: "Only this" }],
          // An option that stays as it is shown, and one that no Blueprint allows.
          ["dimension-grade", "dimension.option-revised", { ...gem, appliesWhen: clauses }],
          ["dimension-grade", "dimension.option-revised", { ...gem, code: "gem" }],
          ["dimension-grade", "dimension.option-added", { optionId: "fair", code: "fair", label: "Fair" }],
          ["dimension-grade", "dimension.option-revised", { optionId: "fair", code: "fair", label: "Fair 2" }],
        ] as const) {
          const before = await versions();
          const { globalPosition } = await append(stream, type, payload);
          expect(await probe(Number(globalPosition), 1)).toBe("matched");
          expect(await versions()).toEqual(before);
          await drained(String(globalPosition));
          await same();
          expect(await cursors(native)).toEqual([]);
        }

        // A renamed Category whose native pass had no room left for its items: the name is
        // stored from then on, but the next pass still refreshes them.
        const small = Number(
          (await append("category-other", "category.revised", { name: "Other two" })).globalPosition,
        );
        const large = Number((await append("category-series", "category.revised", { name: "Waited" })).globalPosition);
        // An event left pending without a refresh still counts as one.
        expect(await probe(small, 2)).toBe("matched");
        expect(await cursors(native)).toMatchObject([{ cursor_id: null, completed: false }]);
        expect(await named("Waited")).toBe(0);
        expect(await probe(small, 500)).toBe("matched");
        expect(await probe(large, 1)).toBe("matched");
        expect(await named("Waited")).toBe(507);
        expect(await cursors(native)).toEqual([]);
        await drained(String(large));
        await same();

        // The incumbent starts a fan-out, native finishes it: same rule, its cursor row.
        await append("category-series", "category.revised", { name: "Handed over" });
        await leased(control, (ctx) => runner(native, source).runOnce({ ...ctx, settleIdleCheckpoints: true }));
        const at = (await append("category-other", "category.revised", { name: "Other two" })).globalPosition;
        expect(await probe(Number(at), 2)).toBe("matched");
        await drained(String(at));
        await same();
        expect(await named("Handed over")).toBe(507);

        // The same with an added option that no Blueprint allows: native ends it where it stands.
        await append("dimension-grade", "dimension.option-added", { optionId: "poor", code: "poor", label: "Poor" });
        await leased(control, (ctx) => runner(native, source).runOnce({ ...ctx, settleIdleCheckpoints: true }));
        expect(await cursors(native)).toMatchObject([{ cursor_id: "many-500", completed: false }]);
        const begun = await versions();
        const later = { ...gem, label: "Gem 2", appliesWhen: clauses };
        const then = Number((await append("dimension-grade", "dimension.option-revised", later)).globalPosition);
        expect(await probe(then, 2)).toBe("matched");
        expect(await versions()).not.toEqual(begun);
        await drained(String(then));
        await same();
        expect(await cursors(native)).toEqual([]);

        // The Blueprint that allows it refreshes its items by itself.
        const optioned = async (label: string) =>
          (
            await native.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_search_items WHERE dimension_filter_values::text LIKE $1",
              [`%"${label}"%`],
            )
          ).rows[0]!.n;
        expect([await optioned("Poor"), await optioned("Gem 2")]).toEqual([0, 502]);
        // The incumbent's retry of the refused slice left the cursor of an applied event behind.
        await inc.query("DELETE FROM event_projection_cascade_progress");
        await append("blueprint-case", "blueprint.dimensions-set", {
          dimensionRules: [{ dimensionId: "grade", allowedOptionIds: ["mint", "poor"] }],
        });
        await pass();
        expect(await optioned("Poor")).toBeGreaterThan(0);
        // And from then on a change of it refreshes every item of the Dimension again.
        const worn = { optionId: "poor", code: "poor", label: "Worn" };
        expect(await relisted([["dimension-grade", "dimension.option-revised", worn]])).toBe(10);
        expect([await optioned("Poor"), await optioned("Worn")]).toEqual([0, 10]);

        // A Blueprint's rules, and what else changes only lists. 492 rows are of one
        // Blueprint, 10 of the other and 5 of none.
        const rules = (blueprint: string, ...allowedOptionIds: string[]) =>
          [
            "blueprint-" + blueprint,
            "blueprint.dimensions-set",
            { dimensionRules: [{ dimensionId: "grade", allowedOptionIds }] },
          ] as const;
        const grades = { name: "Grades", valueKind: "ordered" };
        expect(await relisted([rules("print", "good")])).toBe(492);
        expect(await relisted([rules("print", "good")])).toBe(0);
        expect(await relisted([["dimension-grade", "dimension.revised", grades]])).toBe(502);
        // Two Blueprints in turn: what the first event of each would show is never written.
        const turns = [rules("print", "fair"), rules("case", "fair"), rules("print", "mint"), rules("case", "good")];
        expect(await relisted(turns)).toBe(502);
        expect([await optioned("Fair 2"), await optioned("Gem 2"), await optioned("Good")]).toEqual([0, 492, 10]);
        // Items that get or lose the Blueprint between two of its events.
        const moved = (id: string, blueprintId: string) =>
          ["item-many-" + id, "catalog-item.blueprint-assigned", { blueprintId }] as const;
        const moves = [moved("100", "case"), moved("510", "print"), moved("516", "print")];
        expect(await relisted([rules("print", "fair"), ...moves, rules("print", "good", "mint")])).toBe(494);
        expect([await optioned("Fair 2"), await optioned("Gem 2")]).toEqual([0, 493]);

        // A new name beside new rules: the name refreshes the items in full, in either order,
        // and no later event of that kind takes a refresh over.
        const print = async (name: string) =>
          (
            await native.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_search_items WHERE blueprint_name=$1",
              [name],
            )
          ).rows[0]!.n;
        const renamed = (name: string) => ["blueprint-print", "blueprint.revised", { name }] as const;
        const finish = async (last: string) => {
          for (let i = 0; i < 9 && (await checkpoint(native))!.pos !== last; i++)
            expect(await probe(0, 0)).toBe("mismatch");
          await drained(last);
          await same();
          expect(await cursors(native)).toEqual([]);
        };
        let n = 0;
        const together: readonly (readonly Event[])[] = [
          [rules("print", "fair"), renamed("Name 0")],
          [renamed("Name 1"), rules("print", "mint")],
          [rules("print", "fair"), renamed("Name 2"), renamed("Name 2"), rules("print", "good")],
        ];
        for (const events of together) {
          let last = "";
          for (const event of events) last = String((await append(...event)).globalPosition);
          await finish(last);
          expect(await print("Name " + n++)).toBe(493);
        }
        expect([await optioned("Fair 2"), await optioned("Good")]).toEqual([0, 503]);

        // The pass ends after an event that left its rows to the next: whoever goes on comes to
        // that one.
        for (const goOn of [(last: string) => drained(last, native, control), finish]) {
          for (let i = 0; i < 99; i++) await append("item-many-100", "catalog-item.tags-set", { tags: ["tag " + i] });
          const left = Number((await append(...rules("print", "fair"))).globalPosition);
          const last = String((await append(...rules("print", "mint"))).globalPosition);
          expect(await probe(left, 100)).toBe("matched");
          expect(await optioned("Fair 2")).toBe(0);
          await goOn(last);
          await finish(last);
          expect([await optioned("Fair 2"), await optioned("Gem 2")]).toEqual([0, 493]);
        }

        // Each side goes on from a cursor of the other. The native pass is cut by its time.
        // The Blueprint's 500th item is many-501, because many-100 has another one now.
        await append(...rules("print", "good"));
        await leased(control, (ctx) => runner(native, source).runOnce({ ...ctx, settleIdleCheckpoints: true }));
        expect(await cursors(native)).toMatchObject([{ cursor_id: "many-501", completed: false }]);
        await finish(String((await append(...renamed("Name 2"))).globalPosition));
        expect(await optioned("Good")).toBe(503);
        await native.query(`CREATE FUNCTION slow_list() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(0.06); RETURN NEW; END $$;
          CREATE TRIGGER slow_list BEFORE UPDATE ON discovery_search_items FOR EACH ROW EXECUTE FUNCTION slow_list()`);
        const cut = Number((await append(...rules("print", "mint"))).globalPosition);
        expect(await probe(cut, 0)).toBe("mismatch");
        const [site] = await cursors(native);
        expect(site).toMatchObject({ completed: false });
        const some = await optioned("Gem 2");
        expect(some).toBeGreaterThanOrEqual(100);
        expect(some).toBeLessThan(493);
        await native.query("DROP TRIGGER slow_list ON discovery_search_items");
        await drained(String(cut), native, control);
        await finish(String(cut));
        expect(await optioned("Gem 2")).toBe(493);
        console.info("b: a Blueprint's rules write the lists that show them, once for several events");
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

it.skipIf(!config)(
  "refreshes an item once for a run of its facts, and lands on the incumbent's rows, claims and quarantines",
  async () => {
    if (!config) throw new Error("missing search runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker);
      const { source, inc, native, control, otherControl } = fixture;
      const targets = [native, inc];
      const everywhere = async (sql: string) => {
        for (const db of targets) await db.query(sql);
      };
      const store = createPostgresEventStore({ pool: source });
      let head = 0;
      const append = async (streamId: string, type: string, payload: JsonObject = {}) => {
        const [event] = await store.appendToStream({
          streamId: "catalog." + streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + type, payload }],
        });
        head = Number(event!.globalPosition);
      };
      const item = (id: string, type: string, payload: JsonObject = {}) =>
        append("item-" + id, "catalog-item." + type, payload);
      const blocked = async (db: PgQueryable) =>
        (
          await db.query(
            "SELECT stream_id,state,first_blocked_global_position,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
            [key],
          )
        ).rows;
      const same = async () => {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await cursors(native)).toEqual(await cursors(inc));
        expect(await blocked(native)).toEqual(await blocked(inc));
      };

      await withProbe(config, fixture, async (probe, _recover, retry) => {
        // Counts the rows each side offers the index, in the transactions that commit, and
        // refuses a document that carries one tag.
        await everywhere(`CREATE TABLE refreshes (n int NOT NULL);
          INSERT INTO refreshes VALUES (0);
          CREATE FUNCTION count_refresh() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
            BEGIN
              IF NEW.tags @> '["refused"]' THEN RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='fixture overflow'; END IF;
              UPDATE refreshes SET n=n+1;
              RETURN NEW;
            END $$;
          CREATE TRIGGER count_refresh BEFORE INSERT ON discovery_search_items FOR EACH ROW EXECUTE FUNCTION count_refresh()`);
        // `next` is how many facts a second native pass is left with, `only` how many the first is.
        const refreshes = async (next = 0, only = 0) => {
          await everywhere("UPDATE refreshes SET n=0");
          let processed = 0;
          for (let done = false; !done; ) {
            const pass = await leased(otherControl, (ctx) =>
              runner(inc, source).runOnce({ ...ctx, settleIdleCheckpoints: true }),
            );
            processed += pass.processed;
            done = Number(pass.lastGlobalPosition) === head;
          }
          if (next > 0) expect(await probe(head - next, processed - next)).toBe("matched");
          expect(await probe(head, next || only || processed)).toBe("matched");
          await same();
          const [natives, incumbents] = await Promise.all(
            targets.map(async (db) => (await db.query<{ n: number }>("SELECT n FROM refreshes")).rows[0]!.n),
          );
          return { incumbents, natives };
        };

        for (const [id, name] of [
          ["series", "Series"],
          ["other", "Other"],
        ] as const) {
          await append("category-" + id, "category.created", { categoryId: id, name });
          await append("category-" + id, "category.published");
        }
        const behavior = { filterable: true, searchable: true };
        for (const id of ["number", "rarity"])
          await append("field-" + id, "field.created", { fieldId: id, key: id, name: id, valueType: "text", behavior });
        await append("blueprint-print", "blueprint.created", { blueprintId: "print", name: "Print" });
        await refreshes();

        // As an import writes them. The display identity replaces the names of the creation,
        // so the item is refreshed as it stood before it, too.
        const imported = async (id: string) => {
          await item(id, "created", { itemId: id, title: "Run " + id, description: "New" });
          await item(id, "blueprint-assigned", { blueprintId: "print" });
          await item(id, "field-value-set", { fieldId: "number", value: "7/30" });
          await item(id, "field-value-set", { fieldId: "rarity", value: "Rare" });
          await item(id, "category-assigned", { categoryId: "series" });
          await item(id, "tags-set", { tags: ["run"] });
          await item(id, "image-urls-set", { imageUrls: ["https://img.example/run.png"] });
          await item(id, "product-asset-sets-set", { productAssetSets: [{ role: "front", urls: [] }] });
          await item(id, "image-fallback-set", { imageFallback: { kind: "placeholder" } });
          await item(id, "published");
          await item(id, "display-identity-resolved", { catalogItemId: id, title: "Shown " + id });
        };
        for (const id of ["a", "b", "c"]) await imported(id);
        expect.soft(await refreshes()).toEqual({ incumbents: 33, natives: 6 });

        // What a product contains shows the item's names, also those a run gave it.
        const line = {
          containerCatalogItemId: "c",
          containerProductId: "box",
          contentTypeId: "insert",
          resolutionStatus: "resolved",
        };
        await append("product-contents-c", "product-contents.resolved", {
          containerCatalogItemId: "c",
          containerProductId: "box",
          lines: [{ ...line, lineId: "one", containedCatalogItemId: "a", containedProductId: "card" }],
        });
        await refreshes();
        await item("a", "published");
        await item("a", "tags-set", { tags: ["inside"] });
        await item("a", "display-identity-resolved", { catalogItemId: "a", title: "Inside" });
        // Its new status and its new name each refresh the product that contains it, too.
        expect.soft(await refreshes()).toEqual({ incumbents: 5, natives: 3 });
        expect(
          (await native.query("SELECT content_search_text FROM discovery_search_product_contents")).rows,
        ).toMatchObject([{ content_search_text: "Inside" }]);

        // Another stream's fact in between ends a run.
        for (const n of [1, 2]) {
          await item("a", "tags-set", { tags: ["apart " + n] });
          await item("b", "tags-set", { tags: ["apart " + n] });
        }
        expect.soft(await refreshes()).toEqual({ incumbents: 4, natives: 4 });

        // Embeddings: kept where the text stays, dropped where it changed, also when a later
        // fact of the run puts it back.
        const embed = () =>
          everywhere(`UPDATE discovery_search_items SET search_embedding=array_fill(0.25::real,ARRAY[1024])::halfvec(1024),
            embedding_model='fixture',embedding_updated_at='2025-01-01T00:00:00Z'`);
        const embedded = async () =>
          (
            await native.query<{ id: string }>(
              "SELECT catalog_item_id AS id FROM discovery_search_items WHERE search_embedding IS NOT NULL ORDER BY 1",
            )
          ).rows.map((row) => row.id);
        await embed();
        await item("a", "image-urls-set", { imageUrls: [] });
        await item("a", "image-fallback-cleared");
        await item("b", "metadata-revised", { description: "For a moment" });
        await item("b", "tags-set", { tags: ["again"] });
        await item("b", "metadata-revised", { description: "New" });
        expect.soft(await refreshes()).toEqual({ incumbents: 5, natives: 3 });
        expect.soft(await embedded()).toEqual(["a", "c"]);

        // An archive removes the row and its embedding, whatever comes after it.
        await embed();
        await item("a", "tags-set", { tags: ["kept"] });
        await item("a", "archived");
        await item("a", "metadata-revised", { description: "New" });
        await item("a", "published");
        await item("a", "tags-set", { tags: ["back"] });
        await refreshes();
        expect.soft(await embedded()).toEqual(["b", "c"]);

        // A fan-out between two runs: each of the page's facts is applied alone.
        await item("b", "tags-set", { tags: ["before"] });
        await item("b", "metadata-revised", { description: "Before" });
        await append("category-series", "category.revised", { name: "Renamed" });
        await item("b", "tags-set", { tags: ["after"] });
        await item("b", "metadata-revised", { description: "After" });
        expect.soft(await refreshes()).toEqual({ incumbents: 7, natives: 7 });
        // One that changes nothing an item shows leaves the runs beside it as they are.
        await item("b", "tags-set", { tags: ["one"] });
        await item("b", "metadata-revised", { description: "One" });
        await append("category-series", "category.revised", { name: "Renamed", description: "Only this" });
        await item("b", "tags-set", { tags: ["two"] });
        await item("b", "metadata-revised", { description: "Two" });
        expect.soft(await refreshes()).toEqual({ incumbents: 7, natives: 2 });

        // More facts than a page holds: one refresh for each page.
        for (let n = 0; n < 130; n++) await item("c", "field-value-set", { fieldId: "f" + n, value: "v" + n });
        expect.soft(await refreshes(30)).toEqual({ incumbents: 130, natives: 2 });

        // Each value of the run that is replaced is judged, also beside one a fact before it replaced.
        await item("c", "metadata-revised", { description: "First" });
        await item("c", "tags-set", { tags: ["first"] });
        await item("c", "metadata-revised", { description: "Second" });
        await item("c", "tags-set", { tags: ["second"] });
        expect.soft(await refreshes()).toEqual({ incumbents: 4, natives: 3 });

        // Each of these facts takes 3.5 s natively, so a run of them outlasts the quarter of
        // the 40 s pass in which a page starts events.
        const asleep = async () =>
          (await pools.admin.query("SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'")).rowCount === 1;
        await native.query(`CREATE FUNCTION slow_field() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(3.5); RETURN NEW; END $$;
          CREATE TRIGGER slow_field BEFORE UPDATE OF field_values ON discovery_search_catalog_items
            FOR EACH ROW WHEN (NEW.catalog_item_id='a') EXECUTE FUNCTION slow_field()`);
        const slow = (n: number) => item("a", "field-value-set", { fieldId: "slow" + n, value: "Slow " + n });

        // Another worker takes the group over inside a run: nothing of the run is kept.
        const before = [await rows(native), await ledger(native), await checkpoint(native), await blocked(native)];
        await everywhere("UPDATE refreshes SET n=0");
        for (const n of [1, 2]) await slow(n);
        const lost = probe(head, 2);
        await expect.poll(asleep, { timeout: 30_000, interval: 50 }).toBe(true);
        const port = createPostgresWorkerLeasePort(control);
        await control.query(
          "UPDATE platform_control_leases SET expires_at=now()-interval '1 second' WHERE lease_name=$1",
          [leaseName],
        );
        const takeover = await port.acquireLease({ leaseName, ownerId: "search-takeover", ttlMs: 60_000 });
        if (!takeover) throw new Error("missing takeover lease");
        expect(await lost).toBe("lease lost");
        await port.releaseLease(takeover);
        expect([await rows(native), await ledger(native), await checkpoint(native), await blocked(native)]).toEqual(
          before,
        );
        expect(await refreshes()).toEqual({ incumbents: 2, natives: 1 });

        // The page's time to start events ends inside a run: the fact that then takes over what
        // was left to it leaves nothing on, and the page commits with it. The rest is the next pass's.
        // The writes of these facts wait on the native side until there are 50. So the page sees their
        // time, 12.5 s, before the fact that follows them.
        await native.query(`CREATE OR REPLACE FUNCTION slow_field() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(0.25); RETURN NEW; END $$`);
        for (let n = 3; n < 53; n++) await slow(n);
        await item("a", "tags-set", { tags: ["in time"] });
        await item("a", "tags-set", { tags: ["later"] });
        await native.query("UPDATE refreshes SET n=0");
        expect(await probe(head - 1, 51)).toBe("matched");
        expect((await native.query("SELECT tags FROM discovery_search_items WHERE catalog_item_id='a'")).rows).toEqual([
          { tags: ["in time"] },
        ]);
        expect((await native.query("SELECT n FROM refreshes")).rows).toEqual([{ n: 1 }]);
        await native.query("DROP TRIGGER slow_field ON discovery_search_catalog_items");
        expect(await refreshes(0, 1)).toEqual({ incumbents: 52, natives: 1 });

        // A value the index refuses, which a later fact of the page would have replaced: the
        // fact that set it is quarantined on both sides, and the ones after it wait.
        await item("b", "metadata-revised", { description: "Applied" });
        await item("b", "tags-set", { tags: ["refused"] });
        await item("b", "field-value-cleared", { fieldId: "rarity" });
        await item("b", "tags-set", { tags: ["repaired"] });
        await item("b", "image-fallback-cleared");
        // One that nothing replaces, in the middle of its run.
        await item("c", "metadata-revised", { description: "Applied" });
        await item("c", "tags-set", { tags: ["refused"] });
        await item("c", "image-fallback-cleared");
        expect.soft(await refreshes()).toEqual({ incumbents: 2, natives: 2 });
        expect(await blocked(native)).toMatchObject([
          { stream_id: "catalog.item-b", deferred_event_count: 3 },
          { stream_id: "catalog.item-c", deferred_event_count: 1 },
        ]);
        await everywhere("DROP TRIGGER count_refresh ON discovery_search_items");
        for (const id of ["b", "c"]) {
          const reply = await retry("catalog.item-" + id);
          const incumbent = await leased(otherControl, (ctx) =>
            runner(inc, source).retryBlockedStream("catalog.item-" + id, ctx),
          );
          expect([reply.split(" ")[0], incumbent.state]).toEqual(["resolved", "resolved"]);
        }
        await same();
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
