import type { PgPoolClient, PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { all } from "../../source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import {
  JOBS,
  LINKS,
  PARTS,
  RECORDS,
  REQUESTS,
  SETS,
  STATE,
  UNITS,
  type Start,
} from "./scope-sync-batch-starts-parity.test-support";

const NAMES = "tcgplayer:mtg:single-card:source-observation-import";
const BOXES = "tcgplayer:mtg:sealed-product:source-observation-import";
const DUELS = "tcgplayer:yugioh:single-card:source-observation-import";
const PACKS = "tcgplayer:pokemon:sealed-product:source-observation-import";
const DEX = "tcgdex:pokemon:single-card:source-observation-import";
const CREATURES = "tcgplayer:pokemon:single-card:source-observation-import";
const MONSTERS = "ygoprodeck:yugioh:single-card:reference-data";

type Batch = Readonly<{ budget?: JsonObject; again?: boolean; age?: string; status?: string }>;
/** What the cases of a batch's starts share. */
type Tools = Readonly<{
  inc: PgTransactionalPool;
  native: PgTransactionalPool;
  raw: PgTransactionalPool;
  start: Start;
  note: (label: string, line: string) => void;
  turned: (label: string, variables?: Readonly<Record<string, string>>, lane?: number) => Promise<void>;
  gone: () => Promise<void>;
  placed: (record: string, unit: string, given?: JsonObject) => Promise<void>;
  magic: (record: string) => Promise<void>;
  batch: (
    id: string,
    waiting: readonly Readonly<{ of: JsonObject; providers?: readonly string[]; row?: string }>[],
    more?: Batch,
  ) => Promise<void>;
  without: () => Promise<void>;
  scopeOf: (record: string, given?: JsonObject) => JsonObject;
  copy: () => Promise<void>;
  said: (db: PgQueryable, batch: string) => Promise<string>;
  named: (db: PgQueryable) => Promise<(text: string) => string>;
}>;

/** What a batch asks the operator's extension for: how it is queued, joined, opened, and closed without an answer. */
export async function requestsOf({
  inc,
  native,
  raw,
  start,
  note,
  turned,
  gone,
  placed,
  magic,
  batch,
  without,
  scopeOf,
  copy,
  named,
}: Tools) {
  const recorded = (record: string, given: JsonObject = {}) =>
    inc.query(
      `INSERT INTO ${RECORDS} (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name,lifecycle_status)
        SELECT $1,g.product_domain,g.scope_kind,g.scope_kind,$1,$1,$1,g.lifecycle_status FROM jsonb_to_record($2) AS g(product_domain text,scope_kind text,lifecycle_status text)`,
      [
        record,
        JSON.stringify({ product_domain: "magic", scope_kind: "product-line", lifecycle_status: "active", ...given }),
      ],
    );
  /** A set as the marketplace listed it when the extension last read its names. */
  const listed = (label: string, id: string, given: JsonObject = {}, unit = BOXES, line = "1") => {
    const clean = label.replace("Time Spiral: ", "");
    return inc.query(
      `INSERT INTO ${SETS} (provider_key,unit_key,scope_kind,source_query_kind,language_code,external_id,label,parents,metadata,observation_hash,scan_id,scanned_at)
        VALUES ('tcgplayer',$1,'set','set-names','en',$2,$3,$4,$5,$2,'scan','2026-01-01')`,
      [
        unit,
        clean,
        label,
        JSON.stringify([line]),
        JSON.stringify({
          productLineId: line,
          setNameId: id,
          cleanSetName: clean,
          active: "true",
          grantId: "grant_one",
          ...given,
        }),
      ],
    );
  };
  const line = (record: string) => scopeOf(record, { reference: { kind: "product-line", scopeRecordId: record } });
  const tcgplayer = ["tcgplayer"];
  /** How each request and its job stand. */
  const requests = async (label: string) => {
    const rows = await all(
      native,
      `SELECT concat_ws(' ',job_id,job_kind,status,progress->>'phase',error_message,'line',product_line_id,'of',payload->>'syncRunId',
          CASE WHEN closed_at IS NOT NULL THEN 'closed' WHEN deadline IS NOT NULL THEN 'open' ELSE 'waits' END,
          payload->'scope'->>'setId',payload->'scope'->>'setName') AS says
        FROM ${REQUESTS} JOIN ${JOBS} USING (job_id) ORDER BY ${JOBS}.created_at,job_id,generation`,
    );
    note(label + "-requests", (await named(native))(rows.map((row) => String(row.says)).join(", ") || "none"));
  };
  const both = async (label: string, variables: Readonly<Record<string, string>> = {}, lane = 0) => {
    await turned(label, variables, lane);
    await requests(label);
  };
  const seen = () => inc.query(`UPDATE ${UNITS} SET claim_owner_id=NULL,claimed_until=NULL WHERE state='running'`);
  const busy = () =>
    inc.query(
      `UPDATE ${UNITS} SET claim_owner_id='another',claimed_until=now()+interval '30 minutes' WHERE state='running'`,
    );

  // The set names of a game: queued, opened, not answered in time, and what its scope and batch make of that.
  await gone();
  await recorded("scope_magic");
  await batch("names", [{ of: line("scope_magic"), providers: tcgplayer }]);
  await both("e-asked");
  await busy();
  await both("e-opened", {}, 1);
  await both("e-waits", {}, 1);
  await inc.query(`UPDATE ${REQUESTS} SET attempts=1,attempt_until=now()-interval '1 second'`);
  await both("e-once-more", {}, 1);
  await inc.query(`UPDATE ${REQUESTS} SET attempts=2`);
  await both("e-tried-twice", {}, 1);
  await seen();
  await both("e-ended");

  // The next one is opened once the one before it is closed, also when that was in the same pass.
  await gone();
  await recorded("scope_magic");
  await recorded("scope_duels", { product_domain: "yugioh" });
  const duels = scopeOf("scope_duels", {
    productDomain: "yugioh",
    reference: { kind: "product-line", scopeRecordId: "scope_duels" },
  });
  const two = { budget: { maxScopesPerTurn: 2, defaultProviderConcurrency: 2 } };
  await batch(
    "lines",
    [
      { of: line("scope_magic"), providers: tcgplayer },
      { of: duels, providers: tcgplayer },
    ],
    two,
  );
  await both("e-two");
  await busy();
  await both("e-two-first", {}, 1);
  await inc.query(`UPDATE ${REQUESTS} SET deadline=now()-interval '1 second' WHERE deadline IS NOT NULL`);
  await both("e-two-next", {}, 2);
  const stopped = { CATALOG_INTEGRATION_WORKER_MODE: "disabled" };
  await both("e-two-stays", stopped, 1);

  // Two scopes that ask for the same share a request, before and after it was opened.
  await gone();
  await recorded("scope_magic");
  await recorded("scope_other");
  await batch(
    "shared",
    [
      { of: line("scope_magic"), providers: tcgplayer },
      { of: line("scope_other"), providers: tcgplayer },
    ],
    two,
  );
  await both("e-joined");
  await busy();
  await both("e-joined-opened", {}, 1);
  await recorded("scope_third");
  await batch("later", [{ of: line("scope_third"), providers: tcgplayer }]);
  await inc.query(`UPDATE ${UNITS} SET state='completed' WHERE batch_id='shared'`);
  await both("e-joined-open");
  await inc.query(`UPDATE ${UNITS} SET state='completed'`);
  await inc.query(`UPDATE ${REQUESTS} SET closed_at=now()`);
  await inc.query(`UPDATE ${JOBS} SET status='completed' WHERE job_kind='extension-set-names'`);
  await recorded("scope_fourth");
  await batch("anew", [{ of: line("scope_fourth"), providers: tcgplayer }]);
  await both("e-after-answer");

  // A worker that died left its run without imports: the same start goes on with it.
  const died = async (rows: string, attempt = 1) => {
    await gone();
    await recorded("scope_magic");
    await batch("dead", [{ of: line("scope_magic"), providers: tcgplayer }]);
    await turned("e-died-asked");
    await inc.query(
      `UPDATE ${JOBS} SET result=NULL,status='queued',completed_at=NULL,updated_at=created_at,progress='{"phase":"processing","completed":0,"total":1,"currentName":null,"status":null}'
        WHERE job_kind='catalog-sync-scope'`,
    );
    await inc.query(`DELETE FROM ${STATE}`);
    await inc.query(
      `UPDATE ${UNITS} SET sync_run_id=NULL,attempt_count=$1,claim_owner_id='dead',claimed_until=now()-interval '1 second'`,
      [attempt],
    );
    if (rows) await inc.query(rows);
  };
  const child = "job_kind='extension-set-names'";
  const closed = `UPDATE ${REQUESTS} SET closed_at=now()`;
  const left: Readonly<Record<string, readonly [string, number?]>> = {
    "e-died-linked": [""],
    "e-died-unlinked": [`DELETE FROM ${LINKS[0]}`],
    "e-died-earlier": [`DELETE FROM ${JOBS} WHERE ${child}`],
    "e-died-opened": [
      `UPDATE ${REQUESTS} SET deadline=now()+interval '15 minutes';
       UPDATE ${JOBS} SET status='running',started_at=created_at,progress=progress||'{"phase":"waiting-for-extension"}' WHERE ${child}`,
    ],
    "e-died-answered": [
      `${closed};UPDATE ${JOBS} SET status='completed',completed_at=now(),progress=progress||'{"phase":"completed"}',
        result='{"requested":1,"imported":1,"observed":7,"failed":0,"outcomes":[]}' WHERE ${child}`,
    ],
    "e-died-failed": [
      `${closed};UPDATE ${JOBS} SET status='failed',error_message='extension-unavailable',result='{"requested":1,"imported":0,"observed":0,"failed":1,"outcomes":[]}' WHERE ${child}`,
    ],
    "e-died-cancelled": [
      `${closed};UPDATE ${JOBS} SET status='failed',error_message='Operator cancelled provider import job.' WHERE ${child}`,
    ],
    "e-died-of-another": [
      `UPDATE ${JOBS} SET event_context=event_context||'{"tenantId":"tnt_other"}' WHERE NOT ${child}`,
    ],
    "e-died-another-attempt": ["", 2],
  };
  for (const [label, [rows, attempt]] of Object.entries(left)) {
    await died(rows, attempt);
    // No request is opened, so that the start is all there is to see.
    await both(label, stopped);
  }

  // Sealed products of a set beside the imports of its cards, and the names the marketplace may list it by.
  const tsp = scopeOf("scope_tsp");
  const set = { scope_kind: "set" };
  const boxed = async (mapping: JsonObject = {}) => {
    await gone();
    await recorded("scope_tsp", set);
    await magic("scope_tsp");
    await placed("scope_tsp", BOXES, { set_id: null, product_line_id: "1", ...mapping });
  };
  const ofSet = (label: string, variables: Readonly<Record<string, string>> = {}) =>
    batch("set", [{ of: tsp, providers: ["mtgjson", "scryfall", "tcgplayer"] }]).then(() => both(label, variables));
  await boxed();
  await listed("Time Spiral", "2061");
  await ofSet("p-by-name");
  const settled = async () => {
    await inc.query(
      `UPDATE ${JOBS} SET status='completed',progress=progress||'{"phase":"completed"}',result='{"requested":1,"imported":4,"observed":5,"failed":0,"outcomes":[]}',
        started_at=created_at,completed_at=now(),updated_at=now() WHERE job_kind<>'catalog-sync-scope'`,
    );
    await inc.query(`UPDATE ${REQUESTS} SET closed_at=now()`);
    await inc.query(`UPDATE ${STATE} SET state='settled'`);
    await without();
  };
  await settled();
  await ofSet("p-settled");
  await boxed({ set_name: "Time Spiral: Remastered " });
  await listed("Time Spiral: Remastered ", "2062");
  await ofSet("p-by-label");
  await boxed({ set_name: null, set_id: "2061", language_coordinates: { languageCode: "EN" } });
  await listed("Time Spiral", "2061");
  await listed("Planar Chaos", "2070");
  await ofSet("p-by-id");
  // An operator types the set alone, and a page names a set as an expansion.
  await boxed({ product_line_id: null });
  await listed("Time Spiral", "2061");
  await ofSet("p-typed");
  await boxed();
  await listed("Time Spiral", "2061");
  const fromPage = scopeOf("scope_tsp", { reference: { kind: "expansion", scopeRecordId: "scope_tsp" } });
  await batch("set", [{ of: fromPage, providers: ["mtgjson", "scryfall", "tcgplayer"] }]);
  await both("p-from-page");
  const unplaced: Readonly<Record<string, readonly [mapping: JsonObject, id?: string, metadata?: JsonObject]>> = {
    "p-unlisted": [{ set_name: "Legends" }],
    "p-inactive": [{}, "2061", { active: "false" }],
    "p-ungranted": [{}, "2061", { grantId: null }],
    "p-odd-id": [{}, "0061"],
    "p-large-id": [{}, "2147483648"],
    "p-other-line": [{ product_line_id: "3" }],
    "p-other-language": [{ language_coordinates: { languageCode: "ja" } }],
    "p-two-ids": [{ set_id: "9" }],
  };
  for (const [label, [mapping, id = "2061", metadata]] of Object.entries(unplaced)) {
    await boxed(mapping);
    await listed("Time Spiral", id, metadata);
    await ofSet(label);
  }
  await boxed({ set_name: "Remastered" });
  await listed("Time Spiral: Remastered", "2061");
  await listed("Remastered", "2062", { cleanSetName: "Remastered" }, NAMES);
  await inc.query(
    `UPDATE ${SETS} SET unit_key=$1,external_id='Again',label='Remastered',metadata=metadata||'{"cleanSetName":"Again"}' WHERE unit_key=$2`,
    [BOXES, NAMES],
  );
  await ofSet("p-listed-twice");

  // Parts that came in are not kept once nobody sent the rest in time.
  await boxed();
  await listed("Time Spiral", "2061");
  await batch("set", [{ of: scopeOf("scope_tsp", { productForm: "sealed-product" }), providers: tcgplayer }]);
  await both("p-sealed-only");
  await busy();
  await both("p-opened", {}, 1);
  await inc.query(`UPDATE ${REQUESTS} SET attempts=1,attempt_until=now()-interval '1 second'`);
  await inc.query(
    `INSERT INTO ${PARTS} (request_id,part_index,digest,byte_count,product_ids,post) SELECT request_id,n,'digest',7,'{5}','{"products":[]}' FROM ${REQUESTS},generate_series(0,1) n`,
  );
  await both("p-abandoned", {}, 1);
  const kept = await all(native, `SELECT count(*)||' '||count(post) AS kept FROM ${PARTS}`);
  note("p-abandoned-parts", String(kept[0]!.kept));

  // The cards of a set, for a game whose own source does not know the marketplace's products.
  await gone();
  await recorded("scope_lob", { ...set, product_domain: "yugioh" });
  await placed("scope_lob", DUELS, { set_id: null, set_name: "Legend of Blue Eyes", product_line_id: "2" });
  await placed("scope_lob", MONSTERS, { set_id: null, set_name: "Legend of Blue Eyes White Dragon" });
  await listed("Legend of Blue Eyes", "77", {}, DUELS, "2");
  const lob = [{ of: scopeOf("scope_lob", { productDomain: "yugioh" }), providers: ["tcgplayer", "ygoprodeck"] }];
  await batch("cards", lob);
  await both("p-cards");
  // The marketplace's cards are asked for again each time.
  await settled();
  await batch("again", lob);
  await both("p-cards-again");

  // Both of a set: each unit has a request of its own, and the run ends once both are answered.
  const asks = "job_kind='extension-sealed-products'";
  const ofCards = `payload->'scope'->>'ingestionUnitKey'='${CREATURES}'`;
  const twice = async (label: string) => {
    await gone();
    await recorded("scope_df", { ...set, product_domain: "pokemon" });
    for (const unit of [PACKS, CREATURES]) {
      await placed("scope_df", unit, { set_id: null, set_name: "Dragon Frontiers", product_line_id: "3" });
      await listed("Dragon Frontiers", "1411", {}, unit, "3");
    }
    await placed("scope_df", DEX, { set_id: "ex15", set_name: "Dragon Frontiers" });
    const providers = ["tcgdex", "tcgplayer"];
    const selected = { requiredUnitKeys: [], selectedUnitKeys: [DEX, PACKS, CREATURES], excludedUnitKeys: [] };
    const of = scopeOf("scope_df", { productDomain: "pokemon", providerParticipation: selected });
    await batch("two", [{ of, providers }]);
    await both(label, stopped);
  };
  const answered = async (which: string) => {
    await inc.query(
      `UPDATE ${REQUESTS} SET closed_at=now() WHERE job_id IN (SELECT job_id FROM ${JOBS} WHERE ${which})`,
    );
    await inc.query(
      `UPDATE ${JOBS} SET status='completed',progress=progress||'{"phase":"completed"}',result='{"requested":1,"imported":1,"observed":7,"failed":0,"outcomes":[]}',
        started_at=created_at,completed_at=now(),updated_at=now() WHERE job_kind<>'catalog-sync-scope' AND ${which}`,
    );
    await seen();
  };
  await twice("p-two-units");
  await answered(`NOT ${ofCards}`);
  await both("p-two-units-one-answered", stopped);
  await answered(ofCards);
  await both("p-two-units-answered", stopped);
  // A start that died between the two goes on with the second.
  const begun = async () => {
    await inc.query(
      `UPDATE ${JOBS} SET result=NULL,status='queued',completed_at=NULL,updated_at=created_at,progress='{"phase":"processing","completed":0,"total":3,"currentName":null,"status":null}'
        WHERE job_kind='catalog-sync-scope'`,
    );
    await inc.query(`DELETE FROM ${STATE}`);
    await inc.query(
      `UPDATE ${UNITS} SET sync_run_id=NULL,attempt_count=1,claim_owner_id='dead',claimed_until=now()-interval '1 second'`,
    );
  };
  await twice("p-two-units-asked");
  await begun();
  await inc.query(`DELETE FROM ${JOBS} WHERE ${asks} AND ${ofCards}`);
  await both("p-two-units-one-asked", stopped);
  await begun();
  await both("p-two-units-both-asked", stopped);
  // A run that names one job for both did not ask for the cards.
  await twice("p-one-for-both");
  await inc.query(
    `UPDATE ${JOBS} run SET result=jsonb_set(run.result,'{childJobs,2,childJobId}',to_jsonb(job.job_id)) FROM ${JOBS} job
      WHERE run.job_kind='catalog-sync-scope' AND job.${asks} AND job.${ofCards.replace("=", "<>")}`,
  );
  await answered("true");
  await both("p-one-for-both-answered", stopped);

  // What is refused: a record that is not in use or is another's, and a unit that is stopped.
  const refused: Readonly<Record<string, readonly [JsonObject | null, Readonly<Record<string, string>>?]>> = {
    "q-draft": [{ lifecycle_status: "draft" }],
    "q-other-kind": [{ scope_kind: "series" }],
    "q-other-game": [{ product_domain: "pokemon" }],
    "q-no-record": [null],
    "q-stopped": [{}, { CATALOG_INTEGRATION_IMPORTS_DISABLED: "tcgplayer" }],
    "q-emergency": [{}, { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS: NAMES }],
  };
  for (const [label, [record, variables]] of Object.entries(refused)) {
    await gone();
    if (record) await recorded("scope_magic", record);
    await batch("refused", [{ of: line("scope_magic"), providers: tcgplayer }]);
    await both(label, variables);
  }

  // While somebody else opens a request, this one leaves that to them.
  await gone();
  await recorded("scope_magic");
  await batch("turns", [{ of: line("scope_magic"), providers: tcgplayer }]);
  await copy();
  await start().receipt();
  const other: PgPoolClient = await raw.connect();
  try {
    await other.query("SELECT pg_advisory_lock(84518452)");
    note("s-left-to-them", await start().receipt());
    await requests("s-left-to-them");
    await other.query("SELECT pg_advisory_unlock(84518452)");
  } finally {
    other.release();
  }
  note("s-opened", await start().receipt());
  await requests("s-opened");
  await gone();
}
