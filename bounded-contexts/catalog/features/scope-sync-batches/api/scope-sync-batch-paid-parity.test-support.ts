import { randomUUID } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { all } from "../../source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import {
  SCRYDEX_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY as PIRATES,
  scrydexCountQuery,
} from "../../source-observations/api/providers/scrydex/adapter";
import { countFingerprint } from "../domain/count-acquisition";
import { countAccountSlot } from "../read-model/count-store";
import { BATCHES, JOBS, STATE, UNITS, type Waiting } from "./scope-sync-batch-starts-parity.test-support";

export const HISTORY = "catalog_scope_sync_count_history";
export const USAGE = "catalog_scope_sync_count_usage_authority";
/** What a start reads of what is paid for, and never writes. */
export const PAID = [
  ...[HISTORY, USAGE],
  ...["catalog_scope_sync_count_capture_history", "catalog_provider_option_query_cache"],
] as const;

type Tools = Readonly<{
  inc: PgTransactionalPool;
  turned: (label: string) => Promise<void>;
  gone: () => Promise<void>;
  placed: (record: string, unit: string, given?: JsonObject) => Promise<void>;
  batch: (
    id: string,
    waiting: readonly Waiting[],
    more?: Readonly<{ budget?: JsonObject; age?: string; status?: string }>,
  ) => Promise<void>;
  scopeOf: (record: string, given?: JsonObject) => JsonObject;
}>;

const HOUR = 3_600_000;
const environment = process.env.DEPLOYMENT_ENVIRONMENT?.trim() || process.env.NODE_ENV?.trim() || "runtime";
const slot = countAccountSlot(environment, "runtime");

/**
 * The starts of a scope whose imports are paid for: what they are planned with, and which limit stops them. What it
 * tells puts a batch of such a scope, which may start.
 */
export async function paidOf({ inc, turned, gone, placed, batch, scopeOf }: Tools) {
  const when = (ago: number) => new Date(Date.now() - ago).toISOString();
  const [profile] = (await all(
    inc,
    `SELECT profile_key AS key,profile_version AS version FROM catalog_provider_integration_profile_versions
      WHERE ingestion_unit_key=$1 AND active AND lifecycle='active'`,
    [PIRATES],
  )) as [{ key: string; version: string }];
  const retained = (id: string, kind: string, of: Readonly<Record<string, unknown>>) =>
    inc.query(
      `INSERT INTO ${HISTORY} (event_id,account_slot,event_kind,quote_id,query_key,debit_id,scope_record_id,count_kind,payload,recorded_at)
        VALUES ($1,$2,$3,'quote_'||$1,$4,$5,'scope_op','cards',$6,$7)`,
      [id, slot, kind, of.key ?? null, of.debit ?? null, JSON.stringify(of.payload), of.at],
    );
  /** Catalog counted a set so long ago. */
  const counted = async (set: string, totalCount: number, ago = 60_000) => {
    const query = scrydexCountQuery({
      ...{ environment, accountRevision: "runtime", productDomain: "one-piece", unitKey: PIRATES, kind: "cards" },
      ...{ profileKey: profile.key, profileVersion: profile.version, languageCode: "en", parentValue: set },
    });
    const [debit, key] = [randomUUID(), countFingerprint(query)];
    const evidence = {
      ...{ query, validationKind: "page-1-count", sourceId: debit, totalCount, pageSize: 250, returnedPage: 1 },
      ...{ returnedItemCount: Math.min(totalCount, 250), observedAt: when(ago), expiresAt: when(ago - 900_000) },
    };
    await retained(debit, "debit", { key, payload: { query, credits: 1 }, at: when(ago) });
    const payload = { outcome: "complete", evidence };
    await retained(randomUUID(), "result", { key, debit, payload, at: when(ago) });
  };
  /** What a usage read said so long ago, in a period that ends in so many hours. */
  const used = async (consumed: number, { allowance = 50_000, ago = 48 * HOUR, ends = 240 * HOUR } = {}) => {
    const period = { startsAt: when(480 * HOUR), endsAt: when(-ends) };
    const authority = {
      ...{ period, resetsAt: period.endsAt, allowance, remaining: allowance - consumed, consumed },
      ...{ overage: 0, checkedAt: when(ago), failedAt: null },
    };
    await inc.query(`INSERT INTO ${USAGE} (account_slot,payload,folded_through,updated_at) VALUES ($1,$2,0,now())`, [
      slot,
      JSON.stringify(authority),
    ]);
  };
  const pirates = (record: string, set: string) => placed(record, PIRATES, { set_id: set, set_name: "Set " + set });
  const scope = (record: string, estimatedRequestCount: number | null = null): Waiting => ({
    of: scopeOf(record, {
      ...{ productDomain: "one-piece", productForm: "single-card", languageCode: "en" },
      providerParticipation: { selectedUnitKeys: [PIRATES], requiredUnitKeys: [PIRATES] },
    }),
    providers: ["scrydex"],
    confirmed: [{ providerKey: "scrydex", unitKey: PIRATES, selected: true, estimate: { estimatedRequestCount } }],
  });
  const may = (scrydex: number, more: JsonObject = {}) => ({
    budget: { creditedProviderRequestLimits: { scrydex }, ...more },
  });
  /** An import of no batch, with what its sets say they asked. */
  const byHand = (status: "running" | "completed", ...asked: readonly (number | null)[]) =>
    inc.query(
      `INSERT INTO ${JOBS} (job_id,job_kind,status,payload,progress,result,event_context,attempt_count,started_at,completed_at,created_at,updated_at)
        VALUES ('job_by_hand','import',$1,$2,'{"phase":"processing"}',$3,'{}',1,now(),CASE $1 WHEN 'completed' THEN now() END,now()-interval '30 minutes',now())`,
      [
        status,
        JSON.stringify({ action: "import", scope: { provider: "scrydex", ingestionUnitKey: PIRATES } }),
        JSON.stringify({
          outcomes: asked.map((actualRequestCount) => ({ providerUsageEvidence: { actualRequestCount } })),
        }),
      ],
    );
  const anew = async () => {
    await gone();
    await pirates("scope_op", "OP01");
    await pirates("scope_oq", "OP02");
  };

  // Within its limits an import is planned with what was counted, or as the operator confirmed it.
  await anew();
  await counted("OP01", 300);
  await used(1_000);
  await batch("paid", [scope("scope_op", 2)], may(2));
  await turned("$-counted");
  await anew();
  await counted("OP01", 300, HOUR);
  await used(1_000);
  await batch("paid", [scope("scope_op", 2)], may(2));
  await turned("$-counted-long-ago");
  // One that is under way is joined, which costs nothing more.
  await inc.query(`DELETE FROM ${UNITS}`);
  await inc.query(`DELETE FROM ${BATCHES}`);
  await inc.query(`UPDATE ${JOBS} SET payload=payload-'idempotencyKey' WHERE job_kind='catalog-sync-scope'`);
  await batch("joins", [scope("scope_op")], may(0));
  await turned("$-joined");

  // The batch's own limit, counted over all it asked for, whatever became of that.
  await anew();
  await used(1_000);
  await batch("small", [scope("scope_op", 2)], may(1));
  await turned("$-over-its-limit");
  await anew();
  await used(1_000);
  const two = [scope("scope_op", 2), scope("scope_oq", 2)];
  await batch("spent", two, may(3, { maxScopesPerTurn: 2, defaultProviderConcurrency: 2 }));
  await turned("$-spent");
  await anew();
  await used(1_000);
  await batch("larger", [scope("scope_op", 1)], may(1));
  await counted("OP01", 300);
  await turned("$-larger-than-confirmed");
  // One that was not counted when the operator confirmed it, and is now, counts as that from then on.
  await anew();
  await used(1_000);
  await counted("OP01", 300);
  await batch(
    "since",
    [scope("scope_op"), scope("scope_oq", 2)],
    may(3, { maxScopesPerTurn: 2, defaultProviderConcurrency: 2 }),
  );
  await turned("$-counted-since");
  await anew();
  await used(1_000);
  await batch("tried", [scope("scope_op", 2)], may(3));
  await turned("$-tried");
  await inc.query(`UPDATE ${JOBS} SET status='failed',attempt_count=1,started_at=created_at,completed_at=now(),
      progress=progress||'{"phase":"failed"}' WHERE job_kind='import'`);
  await inc.query(`UPDATE ${UNITS} SET state='queued',sync_run_id=NULL,claimed_until=NULL`);
  await turned("$-tried-again");

  // A run that another worker left open stands for its start: no other one is stored, and no set is asked for again.
  await anew();
  await used(1_000);
  await batch("went", [scope("scope_op", 2)], may(5));
  await turned("$-went-on");
  await inc.query(`UPDATE ${JOBS} SET status='failed',attempt_count=1,started_at=created_at,completed_at=now(),
      progress=progress||'{"phase":"failed"}' WHERE job_kind='import'`);
  await inc.query(`UPDATE ${JOBS} SET result=NULL,status='queued',completed_at=NULL,updated_at=created_at,
      progress='{"phase":"processing","completed":0,"total":1,"currentName":null,"status":null}' WHERE job_kind='catalog-sync-scope'`);
  await inc.query(`DELETE FROM ${STATE}`);
  await inc.query(`UPDATE ${UNITS} SET sync_run_id=NULL,claim_owner_id='dead',claimed_until=now()-interval '1 second'`);
  await turned("$-left-open");

  // A provider that was not asked did not fail: the batch goes on until one does.
  await anew();
  await used(1_000);
  await batch("guarded", [scope("scope_op", 2), scope("scope_oq", 1)], may(1, { providerFailureThreshold: 1 }));
  await turned("$-refused");
  await turned("$-refused-next");
  await inc.query(
    `UPDATE ${UNITS} SET state='failed',error_message='Provider failed.' WHERE scope_record_id='scope_oq'`,
  );
  await inc.query(
    `UPDATE ${UNITS} SET state='queued',sync_run_id=NULL,error_message=NULL,completed_at=NULL WHERE scope_record_id='scope_op'`,
  );
  await turned("$-failed-stops");

  // The month's: what was used as of the last read, and what was asked for since.
  await anew();
  await used(49_999);
  await batch("month", [scope("scope_op", 2)], may(5));
  await turned("$-month-is-over");
  await anew();
  // Its count took a credit too.
  await used(49_998);
  await counted("OP01", 300);
  await batch("month", [scope("scope_op", 1)], may(5));
  await turned("$-month-is-over-for-the-count");
  await anew();
  await used(49_996);
  await batch("since", two, may(5, { maxScopesPerTurn: 2, defaultProviderConcurrency: 2 }));
  await byHand("completed", 1);
  await turned("$-month-ends-between");
  // Another batch may still ask for all its operator allowed.
  await anew();
  await used(49_000);
  await batch("other", [], { ...may(999), status: "running" });
  await batch("month", [scope("scope_op", 2)], may(5));
  await turned("$-month-is-promised");
  await anew();
  await used(50_000, { ends: -HOUR });
  await batch("month", [scope("scope_op", 2)], may(5));
  await turned("$-month-began-anew");

  // What is not known is not asked for.
  for (const [label, status, ...asked] of [
    ["by-hand-running", "running", 1],
    ["by-hand-half-told", "completed", 1, null],
    ["by-hand-told", "completed", 1, 2],
  ] as const) {
    await anew();
    await used(1_000);
    await batch("month", [scope("scope_op", 2)], may(5));
    await byHand(status, ...asked);
    await turned("$-" + label);
  }
  await anew();
  await batch("unread", [scope("scope_op", 2)], may(5));
  await turned("$-usage-unknown");
  await anew();
  await used(1_000);
  await batch("uncounted", [scope("scope_op")], may(5));
  await turned("$-cost-unknown");
  await gone();
  return async (id: string) => {
    await anew();
    await used(1_000);
    await batch(id, [scope("scope_op", 2)], may(5));
  };
}
