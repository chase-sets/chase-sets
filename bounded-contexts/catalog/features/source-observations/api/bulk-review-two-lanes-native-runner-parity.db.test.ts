import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createPostgresEventStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { CatalogMergeCandidateReviewSnapshot } from "../domain/catalog-merge-candidate";
import {
  all,
  asked,
  configuration,
  drained,
  JOB_EVENTS,
  JOBS,
  lane,
  secondLane,
  servicesOf,
  UNITS,
  until,
  type ProbeInput,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { scenesOf } from "./merge-candidate-promotion-scenes.test-support";
import { drawn, promoting } from "./promotion-jobs-native-runner-parity.test-support";
import { scrydexLorcanaCardPrintSourceObservationMappingContract } from "./providers/scrydex/lorcana-executable-mapping-contract";

const config = configuration();
const PLANNED = "merge-candidate.promotion-planned";
const TWO = [2, 2] as const;
const PROMOTION_LEFT = /const PROMOTION_LEFT: &str = "([^"]+)";/u.exec(
  readFileSync(new URL("./bulk-review-jobs-runner/src/postgres.rs", import.meta.url), "utf8"),
)![1]!;

it.skipIf(!config)(
  "promotes cards in two lanes, both native or one of each runtime, with what the incumbent's one lane leaves",
  async () => {
    if (!config) throw new Error("missing catalog bulk review jobs fixture");
    const receipts = await promoting(config, async (bench) => {
      const { native, control, terminals, inc, ofNative, ofIncumbent, studio, note, probe, start, pokemon } = bench;
      const { matched, scene, scope, submit } = scenesOf(bench);
      const onNative = servicesOf(native, {
        pricingPredicateConsumerPool: terminals,
        catalogAssetStorage: ofNative.storage,
      });
      const { sourceObservations } = onNative;
      const isOpen = async (jobs: readonly string[]) =>
        (await all(native, `SELECT FROM ${JOBS} WHERE job_id=ANY($1) AND status IN ('queued','running')`, [jobs]))
          .length > 0;
      const passes = async (jobs: readonly string[], pass: () => Promise<string>) => {
        for (let count = 0; await isOpen(jobs); count++) {
          if (count > 100) throw new Error("the jobs never ended: " + (await bench.unitStates(native, jobs[0]!)));
          const receipt = await pass();
          // What a lane says of a pass that did not end as it should.
          expect(receipt).toMatch(/^(?:ran [\d ]+|processed \d+)(?:; ran [\d ]+)?$/u);
        }
      };
      const natively = (number: 1 | 2, more: ProbeInput = {}) =>
        start({ lane: number, claims: TWO, pictures: studio, ...more });
      const incumbently = (number: 1 | 2) =>
        drained(onNative, control, { name: number === 1 ? lane : secondLane, lanes: 2 });
      /** Who has the two lanes. */
      const pairs = {
        native: (jobs: readonly string[]) =>
          passes(jobs, () => start({ lane: 12, claims: TWO, pictures: studio }).receipt()),
        "native-first": (jobs: readonly string[]) =>
          Promise.all([passes(jobs, () => natively(1).receipt()), passes(jobs, () => incumbently(2))]),
        "native-second": (jobs: readonly string[]) =>
          Promise.all([passes(jobs, () => natively(2).receipt()), passes(jobs, () => incumbently(1))]),
      } as const;
      type Work = (jobs: readonly string[]) => Promise<unknown>;

      /** How many cards were claimed at a time at most, of all jobs and of one, and of how many jobs. */
      const watched = async (work: () => Promise<unknown>) => {
        const most = [0, 0, 0];
        let isDone = false;
        const watching = (async () => {
          while (!isDone) {
            const claimed = (
              await all(native, `SELECT count(*)::int AS n FROM ${UNITS} WHERE state='running' GROUP BY job_id`)
            ).map(({ n }) => Number(n));
            most[0] = Math.max(
              most[0]!,
              claimed.reduce((sum, n) => sum + n, 0),
            );
            most[1] = Math.max(most[1]!, ...claimed);
            most[2] = Math.max(most[2]!, claimed.length);
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        })();
        try {
          await work();
        } finally {
          isDone = true;
          await watching;
        }
        return most;
      };
      const head = async (db: PgQueryable) =>
        Number((await all(db, "SELECT COALESCE(max(global_position),0)::int AS at FROM event_store_events"))[0]!.at);
      /**
       * What jobs left whichever card was first: what each stream was given, how the cards and the jobs ended, and that
       * no set, series or other record came twice.
       */
      const left = async (db: PgQueryable, jobs: readonly string[], from: number) => {
        const streams = await all(
          db,
          `SELECT stream_category||': '||string_agg(event_type,' ' ORDER BY stream_version) AS given
            FROM event_store_events WHERE global_position>$1 AND stream_id NOT LIKE 'catalog.promotion-target-%'
            GROUP BY stream_id,stream_category ORDER BY 1`,
          [from],
        );
        const twice = await all(
          db,
          `SELECT payload->>'typeKey' AS of,payload->>'key' AS key FROM event_store_events
            WHERE event_type='catalog.reference-record.created' GROUP BY 1,2 HAVING count(*)>1`,
        );
        const ended = await all(
          db,
          `SELECT status,progress-'currentCandidateId' AS progress,error_message,claim_owner_id FROM ${JOBS} WHERE job_id=ANY($1) ORDER BY progress::text`,
          [jobs],
        );
        const states = await all(
          db,
          `SELECT unit_id,state,error_message,claim_token FROM ${UNITS} WHERE job_id=ANY($1) ORDER BY 1,2`,
          [jobs],
        );
        const outcomes = [];
        for (const job of jobs) outcomes.push(await bench.outcomes(db, job));
        return { streams: streams.map(({ given }) => given), twice, ended, states, outcomes: outcomes.sort() };
      };
      /** A job's counts only rise, and it ends once, last. */
      const endsOnce = async (jobs: readonly string[]) => {
        for (const job of jobs) {
          const told = await all(
            native,
            `SELECT snapshot->>'status' AS status,(snapshot#>>'{progress,completed}')::int AS completed FROM ${JOB_EVENTS} WHERE job_id=$1 ORDER BY sequence`,
            [job],
          );
          const counts = told.map(({ completed }) => Number(completed));
          expect(counts).toEqual([...counts].sort((one, other) => one - other));
          const ends = told.map(({ status }) => status === "completed" || status === "failed");
          expect(ends.indexOf(true)).toBe(told.length - 1);
        }
      };
      const arranged = async () => {
        await bench.project();
        await bench.lapse([inc]);
        await bench.copy();
        return head(inc);
      };
      /** Both lanes over the cards of these jobs at once, which leave what the incumbent's one lane leaves. */
      const compared = async (
        tag: string,
        jobs: readonly string[],
        work: Work = pairs.native,
        { overlap = true, apart = false }: { overlap?: boolean; apart?: boolean } = {},
      ) => {
        const from = await arranged();
        // Long enough for the other lane to have read all its plan is made of.
        if (overlap) await bench.at(PLANNED, 0.4);
        const most = await watched(() => work(jobs));
        if (overlap) await bench.unhinder([native]);
        await bench.incumbent(bench.picturing);
        const [ours, theirs] = [await left(native, jobs, from), await left(inc, jobs, from)];
        note(tag, ...ours.outcomes);
        console.info(tag, most.join(" "), ours.outcomes.join(" | "));
        if (overlap) expect([most[0], most[apart ? 2 : 1]]).toEqual([2, 2]);
        expect(ours).toEqual(theirs);
        expect(ours.twice).toEqual([]);
        await endsOnce(jobs);
        expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
      };
      const cards = async (prefix: string, first: number, count: number) => {
        for (let at = 0; at < count; at++)
          await matched(`${prefix}_${at}`, [await pokemon(`obs_${prefix}_${at}`, String(first + at))]);
      };
      const ofNewSet = async (code: string, first: number, count: number) => {
        for (let at = 0; at < count; at++)
          await matched(
            `${code}_${at}`,
            [await bench.lorcana(first + at, null, undefined, code)],
            undefined,
            scrydexLorcanaCardPrintSourceObservationMappingContract,
          );
      };
      const named = (reference: string) => ({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:synthetic-" + reference }],
      });
      const statesOf = (job: string) => bench.unitStates(native, job);
      /** Without the names of its cards, since which one is first depends on their ids. */
      const unnamed = (states: string, name: RegExp) => states.replace(name, "card").split(", ").sort().join(", ");
      const progress = async (db: PgQueryable, job: string) =>
        String(
          (
            await all(
              db,
              `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total')) AS at FROM ${JOBS} WHERE job_id=$1`,
              [job],
            )
          )[0]!.at,
        );

      // The claims of both runtimes count against one limit, so beside an incumbent lane that holds a card a native one
      // that keeps to one claim has nothing to do.
      await scene("limit");
      await cards("limit", 10, 3);
      const limited = await submit();
      const from = await arranged();
      await bench.at(PLANNED, 3);
      const holding = incumbently(2);
      await until("a card the incumbent holds", bench.asleep);
      note("a-one-claim", await probe({ claims: [1, 1] }), unnamed(await statesOf(limited), /limit_\d/gu));
      const second = natively(1);
      await until("a second claim", async () => (await statesOf(limited)).split("running").length === 3);
      await second.receipt();
      await holding;
      await bench.unhinder([native]);
      await pairs.native([limited]);
      await bench.incumbent(bench.picturing);
      expect(await left(native, [limited], from)).toEqual(await left(inc, [limited], from));
      note("a-two-claims", await bench.outcomes(native, limited));
      console.info("a: claims beside the incumbent");

      for (const [at, [name, work]] of Object.entries(pairs).entries()) {
        await scene("set_" + name);
        await ofNewSet("TWO" + at, 10 * at + 1, 4);
        await compared("b-new-set-" + name, [await submit()], work);
        // Two jobs over the same card: each lane plans it on the same history.
        await scene("same_" + name);
        await cards("same_" + at, 20 + at, 1);
        await compared("c-same-card-" + name, [await submit(), await submit()], work, { apart: true });
        // Two cards of an Item that is there.
        await scene("item_" + name);
        await pokemon("obs_item_" + at, String(30 + at));
        await bench.services.sourceObservations.promoteObservation({
          observationId: "obs_item_" + at,
          context: asked,
        });
        for (const one of ["a", "b"])
          await matched(`item_${at}_${one}`, [
            await pokemon(`obs_item_${at}_${one}`, `${40 + at}${one === "a" ? 1 : 2}`, named("obs_item_" + at)),
          ]);
        await compared("d-one-item-" + name, [await submit()], work);
        // And of one that either would have made.
        await scene("made_" + name);
        for (const one of ["a", "b"])
          await matched(`made_${at}_${one}`, [
            await pokemon(`obs_made_${at}_${one}`, `${50 + at}${one === "a" ? 1 : 2}`, named("made_" + at)),
          ]);
        await compared("e-one-new-item-" + name, [await submit()], work);
      }
      console.info("b to e: cards that are promoted at once");

      const jobs: string[] = [];
      for (const [at, tag] of ["jobs_1", "jobs_2"].entries()) {
        await scene(tag);
        await cards(tag, 60 + 5 * at, 3);
        jobs.push(await submit());
      }
      await compared("f-two-jobs", jobs, pairs.native, { apart: true });
      console.info("f: two sets at once");

      // A card's owner that lost it still runs when another has it, which applies it meanwhile. The first then leaves it:
      // it had only the card's picture to wait for, so nothing of its own held the other back.
      bench.ask();
      const webp = { type: "image/webp" };
      const owners = {
        native: [() => natively(1).receipt(), () => natively(2).receipt()],
        "lost-incumbent": [() => incumbently(1), () => natively(2).receipt()],
        "lost-native": [() => natively(1).receipt(), () => incumbently(2)],
      } as const;
      for (const [at, [name, [lost, next]]] of Object.entries(owners).entries()) {
        await scene("lost_" + name);
        let asked = 0;
        let answer!: () => void;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        const image = bench.tcgdex("en/lost-" + at, {
          ...webp,
          body: await drawn(21 + at, "webp"),
          held: async () => {
            if (asked++ === 0) await answered;
          },
        });
        await matched("lost_" + at, [await pokemon("obs_lost_" + at, String(70 + at), image)]);
        const job = await submit();
        await compared(
          "g-lost-owner-" + name,
          [job],
          async () => {
            const losing = lost();
            await until("the picture it asks for", () => Promise.resolve(asked === 1));
            await bench.lapse();
            const taken = await next();
            const applied = await statesOf(job);
            answer();
            note("g-lost-owner-" + name + "-meanwhile", taken, applied, await losing);
          },
          { overlap: false },
        );
      }
      // One that dies leaves its card to the other lane, which has gone on with the rest meanwhile.
      await scene("killed");
      await cards("killed", 80, 4);
      const killed = await submit();
      await compared(
        "g-killed",
        [killed],
        async () => {
          await bench.at(PLANNED, 2);
          const dying = natively(1);
          await until("a card under way", bench.asleep);
          await dying.crash();
          await bench.unhinder([native]);
          for (let waits = 0; (await statesOf(killed)).split("completed").length < 4; waits++) {
            if (waits > 50) throw new Error("the other lane did not go on");
            await natively(2).receipt();
          }
          note("g-killed-meanwhile", unnamed(await statesOf(killed), /killed_\d/gu));
          await bench.lapse();
          await passes([killed], () => natively(2).receipt());
          await control.query("DELETE FROM platform_control_leases");
        },
        { overlap: false },
      );
      console.info("g: owners that are lost");

      // A cancelled job ends the cards both lanes have and begins no other. A second job promotes those.
      await scene("cancelled");
      await cards("cancelled", 90, 6);
      const cancelled = await submit();
      const since = await arranged();
      await bench.at(PLANNED, 1);
      const working = start({ lane: 12, claims: TWO });
      await until("two cards under way", async () => (await statesOf(cancelled)).split("running").length === 3);
      await sourceObservations.cancelCatalogMergeCandidateBulkJob({ jobId: cancelled, context: asked });
      const receipt = await working.receipt();
      await bench.unhinder([native]);
      note(
        "h-cancelled",
        receipt,
        await progress(native, cancelled),
        `${(await statesOf(cancelled)).split("completed").length - 1} applied`,
      );
      expect(await probe({ claims: TWO })).toBe("ran 0 0 0 0");
      const { jobId: rest } = await sourceObservations.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-promote",
        scopeRecordId: scope(),
        reason: null,
        context: asked,
      });
      await pairs.native([rest]);
      await bench.incumbent();
      const streams = async (db: PgQueryable, job: string) =>
        (await left(db, [job], since)).streams.filter((given) => String(given).includes("catalog-item.created"));
      expect(await streams(native, rest)).toEqual(await streams(inc, cancelled));
      note("h-the-rest", await progress(native, rest));
      console.info("h: a job that is cancelled");

      // A stop holds for both lanes.
      await scene("stopped");
      await cards("stopped", 100, 2);
      const stopped = await submit();
      await arranged();
      const settings = { CATALOG_INTEGRATION_PROMOTION_DISABLED: "tcgdex" };
      await passes([stopped], () => start({ lane: 12, claims: TWO, settings }).receipt());
      note("i-stopped", await bench.outcomes(native, stopped));
      await bench.incumbent();

      // While the pages that show its cards are far behind no further card of a set is taken, and other jobs go on. Nobody
      // looks how far they are before a first card is claimed, so a worker that has just started takes one.
      await scene("waiting");
      await cards("waiting", 110, 5);
      const waiting = await submit();
      await scene("deferring");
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
      await matched("deferring", [await pokemon("obs_deferring", "120")], blocked);
      await bench.project();
      const { jobId: deferring } = await bench.services.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-defer",
        scopeRecordId: scope(),
        reason: "Later.",
        context: asked,
      });
      await arranged();
      // What the host asks of Catalog while promotions wait.
      const isPromotionLeft = async () => (await all(native, PROMOTION_LEFT)).length > 0;
      expect(await isPromotionLeft()).toBe(true);
      note(
        "j-far-behind",
        await probe({ claims: TWO, behind: [1_001] }),
        await progress(native, waiting),
        await progress(native, deferring),
      );
      note("j-near", await probe({ claims: TWO, behind: [1_000] }), await progress(native, waiting));
      expect([await isOpen([waiting]), await isPromotionLeft()]).toEqual([false, false]);
      console.info("i and j: promotions that are stopped or wait");

      // Others append to Catalog meanwhile, as an import does.
      await scene("imports");
      await cards("imports", 130, 6);
      const beside = createPostgresEventStore({ pool: native });
      const importing = await submit();
      let imported = 0;
      const marks = "fixture.import-beside";
      await arranged();
      await bench.at(PLANNED, 0.2);
      await Promise.all([
        pairs.native([importing]),
        (async () => {
          while (await isOpen([importing])) {
            await beside.appendToStream({
              streamId: `catalog.source-observation-${marks}-${imported}`,
              expectedVersion: 0,
              events: [{ eventType: "catalog.source-observation.recorded", payload: { observationId: marks } }],
              context: asked,
            });
            imported++;
          }
        })(),
      ]);
      await bench.unhinder([native]);
      const kept = await all(native, "SELECT FROM event_store_events WHERE stream_id LIKE $1", [
        `catalog.source-observation-${marks}-%`,
      ]);
      expect(imported).toBeGreaterThan(2);
      expect(kept).toHaveLength(imported);
      note("k-beside-an-import", await progress(native, importing), await bench.outcomes(native, importing));
      await bench.incumbent();

      // Both lanes need a picture for each card. A provider that is down for one has it tried again.
      await scene("pictures");
      for (let at = 0; at < 6; at++)
        await matched(`pictured_${at}`, [
          await pokemon(
            "obs_two_pictured_" + at,
            String(140 + at),
            bench.tcgdex("en/two-" + at, at === 5 ? { status: 503 } : { ...webp, body: await drawn(13 + at, "webp") }),
          ),
        ]);
      const pictured = await submit();
      const last = "https://assets.tcgdex.net/en/two-5/high.webp";
      const down = bench.answers.get(last)!;
      for (const side of [ofNative, ofIncumbent]) side.objects.clear();
      await compared(
        "l-pictures",
        [pictured],
        async () => {
          for (let waits = 0; (await statesOf(pictured)).split("completed").length < 6; waits++) {
            if (waits > 50) throw new Error("the other cards did not end");
            await start({ lane: 12, claims: TWO, pictures: studio }).receipt();
          }
          note("l-pictures-first", unnamed(await statesOf(pictured), /pictured_[0-4]/gu));
          bench.answers.set(last, { ...webp, body: await drawn(31, "webp") });
          await bench.lapse();
          await pairs.native([pictured]);
        },
        { overlap: false },
      );
      expect(down.status).toBe(503);
      expect(ofNative.kept()).toEqual(ofIncumbent.kept());
      console.info("l: pictures for two lanes");
    });
    expect(receipts).toEqual(RECEIPTS);
  },
  1_200_000,
);

const RECEIPTS: readonly string[] = [
  "a-one-claim=ran 0 0 0 0 | card queued 0, card queued 0, card running 1",
  "a-two-claims=limit_0: promoted create; limit_1: promoted create; limit_2: promoted create",
  "b-new-set-native=TWO0_0: promoted create; TWO0_1: promoted create; TWO0_2: promoted create; TWO0_3: promoted create",
  "c-same-card-native=same_0_0: promoted create | same_0_0: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "d-one-item-native=item_0_a: promoted create; item_0_b: promoted create",
  "e-one-new-item-native=made_0_a: promoted create; made_0_b: promoted create",
  "b-new-set-native-first=TWO1_0: promoted create; TWO1_1: promoted create; TWO1_2: promoted create; TWO1_3: promoted create",
  "c-same-card-native-first=same_1_0: promoted create | same_1_0: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "d-one-item-native-first=item_1_a: promoted create; item_1_b: promoted create",
  "e-one-new-item-native-first=made_1_a: promoted create; made_1_b: promoted create",
  "b-new-set-native-second=TWO2_0: promoted create; TWO2_1: promoted create; TWO2_2: promoted create; TWO2_3: promoted create",
  "c-same-card-native-second=same_2_0: promoted create | same_2_0: skipped-not-eligible Catalog Merge Candidate application is already complete.",
  "d-one-item-native-second=item_2_a: promoted create; item_2_b: promoted create",
  "e-one-new-item-native-second=made_2_a: promoted create; made_2_b: promoted create",
  "f-two-jobs=jobs_1_0: promoted create; jobs_1_1: promoted create; jobs_1_2: promoted create | jobs_2_0: promoted create; jobs_2_1: promoted create; jobs_2_2: promoted create",
  "g-lost-owner-native-meanwhile=ran 1 1 1 0 | lost_0 completed 2 | ran 1 0 0 0",
  "g-lost-owner-native=lost_0: promoted create",
  "g-lost-owner-lost-incumbent-meanwhile=ran 1 1 1 0 | lost_1 completed 2 | processed 0",
  "g-lost-owner-lost-incumbent=lost_1: promoted create",
  "g-lost-owner-lost-native-meanwhile=processed 1 | lost_2 completed 2 | ran 1 0 0 0",
  "g-lost-owner-lost-native=lost_2: promoted create",
  "g-killed-meanwhile=card completed 1, card completed 1, card completed 1, card running 1",
  "g-killed=killed_0: promoted create; killed_1: promoted create; killed_2: promoted create; killed_3: promoted create",
  "h-cancelled=ran 1 1 1 0; ran 1 1 1 0 | failed cancelled 2/6 | 2 applied",
  "h-the-rest=completed completed 6/6",
  "i-stopped=stopped_0: failed unexpected-promotion-error Catalog integration promotion is disabled for the configured provider scope.; stopped_1: failed unexpected-promotion-error Catalog integration promotion is disabled for the configured provider scope.",
  "j-far-behind=ran 2 2 2 0 | running processing 1/5 | completed completed 1/1",
  "j-near=ran 4 4 4 0 | completed completed 5/5",
  "k-beside-an-import=completed completed 6/6 | imports_0: promoted create; imports_1: promoted create; imports_2: promoted create; imports_3: promoted create; imports_4: promoted create; imports_5: promoted create",
  "l-pictures-first=card completed 1, card completed 1, card completed 1, card completed 1, card completed 1, pictured_5 queued 2",
  "l-pictures=pictured_0: promoted create; pictured_1: promoted create; pictured_2: promoted create; pictured_3: promoted create; pictured_4: promoted create; pictured_5: promoted create",
];
