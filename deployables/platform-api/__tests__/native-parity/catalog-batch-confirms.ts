import { createHash, randomUUID } from "node:crypto";
import { atOnce, everyCaller, type Bench } from "./bench";
import {
  chosen,
  game,
  id,
  listed,
  mapped,
  mapping,
  observed,
  previews,
  records,
  versions,
  type Stored,
  type Told,
} from "./catalog-batch-previews";
import { done, job, link, named, sync, whole } from "./catalog-imports";
import { candidate } from "./catalog-observations";
import { jobs, type Row } from "./catalog-overview";
import { sameHost, staging, well, withScrydex } from "./catalog-readiness";
import { sides } from "./databases";
import type { Scrydex } from "./scrydex";

const path = "/scope-sync-batches/confirm";
const admin = "platform admin";
const [batches, units] = ["catalog_scope_sync_batches", "catalog_scope_sync_batch_units"] as const;
const history = "catalog_scope_sync_count_history";
const later = "2090-01-02T03:04:05.678Z";

/** What a count is stored under: of its query's members in the order of their names. */
export const fingerprint = (of: unknown) => {
  const sorted = (_: string, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value;
  return createHash("sha256").update(JSON.stringify(of, sorted)).digest("hex");
};
/** The request that counts a set of One Piece. Were it another one, nothing would find the counts stored here. */
const counting = (kind: "cards" | "sealed", set: string) => {
  const about = "images,language,language_code,expansion";
  const query =
    kind === "cards"
      ? {
          ...{ page: "1", page_size: "250", q: `printings:${set}` },
          select: `id,name,number,printed_number,rarity,rarity_code,type,${about},printings,variants`,
        }
      : { page: "1", page_size: "100", select: `id,name,type,${about}` };
  return fingerprint({ method: "GET", path: kind === "cards" ? "cards" : `expansions/${set}/sealed`, query });
};

type Batch = Readonly<{ batchId: string; status: string; fastNoOp: boolean; units: readonly unknown[] }>;

export const confirms = (bench: Bench, scrydex: Scrydex) => {
  const it = previews(bench, scrydex);
  const { compare, databases, at } = bench;
  const asking = (body: unknown) => at(path, admin, { method: "POST", body });
  const told = (name: string, body: unknown, status = 202, relayed = false) =>
    compare.same(name, status, asking(body), { relayed, told: sameHost });
  const count = async () => {
    const { rows } = await databases
      .on("native", "catalog")
      .query<{ n: string }>(`SELECT count(*)::text AS n FROM ${batches}`);
    return Number(rows[0]?.n);
  };
  /** Confirms, and says whether that stored a batch. Both sides tell and store the same. */
  const confirm = async (name: string, body: unknown, more: Readonly<{ status?: number; stores?: boolean }> = {}) => {
    const { status = 202, stores = status === 202 } = more;
    const before = await count();
    const { native } = await told(name, body, status);
    const added = (await count()) - before;
    compare.note(name, added === Number(stores) ? null : `stored ${added} batches`);
    for (const [table, order] of [
      [batches, "created_at, batch_id"],
      [units, "batch_id, ordinal"],
    ] as const)
      await compare.rows(
        `${name}: ${table}`,
        (side) => databases.on(side, "catalog"),
        `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`,
      );
    return native.status === 202 ? native.json<Batch>() : null;
  };
  /** The preview of these scopes, and what confirms it. */
  const looked = async (name: string, body: Row, is?: (told: Told) => string | null) => {
    const own = await it.ask(`${name}, looked at`, body, is);
    return { ...body, planFingerprint: own?.planFingerprint };
  };
  const gone = () => it.both(`TRUNCATE ${units}, ${batches}`);
  /** Without the batches that came after the first. */
  const only = async () => {
    for (const table of [units, batches])
      await it.both(`DELETE FROM ${table} WHERE batch_id <> (SELECT min(batch_id) FROM ${batches})`);
  };
  /** The same confirmation by many at once, which starts one batch. */
  const byMany = async (name: string, body: unknown) => {
    const answers = await atOnce(
      bench,
      name,
      [202],
      Array.from({ length: 6 }, () => asking(body)),
    );
    const started = new Set(answers.map((answer) => (answer.status === 202 ? answer.json<Batch>().batchId : "")));
    compare.note(name, started.size === 1 ? null : `started ${started.size} batches`);
  };
  return { ...it, askingTo: asking, toldOf: told, confirm, looked, gone, only, byMany };
};

/** The imports of a sync, one for each of its two units. */
const links = (cards: string, more: string) =>
  Object.entries({ cards, more }).map(([unit, name]) => link(unit, named(name), "attached-to-child-payload"));
const ready = ({ status, blockers }: Told) => (status === "ready" ? null : `is ${status}: ${JSON.stringify(blockers)}`);
const blocked = ({ status }: Told) => (status === "blocked" ? null : `is ${status}`);

/** The scopes of the other phases, mapped to every provider of their game. */
export async function prepare({
  start,
  add,
  both,
  units: every,
}: Pick<ReturnType<typeof confirms>, "start" | "add" | "both" | "units">) {
  await start();
  await both("DELETE FROM catalog_scope_records");
  await both(`DELETE FROM ${mapped}`);
  await both(`DELETE FROM ${observed} WHERE external_id LIKE 'Batch %'`);
  await add("catalog_scope_records", records);
  const own = await every();
  await add(observed, listed(own, "Upper"));
  await add(
    mapped,
    own.flatMap((one, n) => [
      mapping(one, `${game(one.unit)}_set`, n),
      ...(game(one.unit) === "magic" ? [mapping(one, "Upper", n)] : []),
      ...(one.provider_key === "scrydex" && game(one.unit) === "one-piece" ? [mapping(one, "paid", n)] : []),
      ...(one.provider_key === "scryfall" ? [mapping(one, "free", n)] : []),
    ]),
  );
  return own;
}

export const batchConfirms = withScrydex(async (bench, scrydex) => {
  const it = confirms(bench, scrydex);
  const { add, both, confirm, looked, gone, only, byMany, askingTo, toldOf } = it;
  const { compare } = bench;
  scrydex.answer(well);
  await prepare(it);
  await gone();
  await everyCaller(bench, "catalog.manage", [["POST", path, 409, { body: { ...chosen(), planFingerprint: "p" } }]]);

  // Two scopes whose providers ask for nothing that is paid for.
  const both_ = chosen("magic_set", "Upper");
  const magic = await looked("two sets", both_, ready);
  await confirm("two sets", magic);
  // The same again is told the batch that is under way, also where it would come to something else by now.
  const repeated = { ...magic, planFingerprint: ` ${magic.planFingerprint} ` };
  await confirm("two sets, once more", repeated, { stores: false });
  await both(`UPDATE ${batches} SET status = 'running'`);
  await confirm("two sets, while they are imported", { ...repeated, ...chosen() }, { stores: false });
  for (const [member, whose] of [
    ["forAccountId", "acc_else"],
    ["performedByUserId", "usr_else"],
  ]) {
    await both(`UPDATE ${batches} SET event_context = jsonb_set(event_context, '{audit,${member}}', '"${whose}"')`);
    await confirm(`two sets that another ${member} has under way`, magic);
  }
  await both(`UPDATE ${batches} SET status = 'cancelled'`);
  await confirm("two sets whose batch was cancelled", magic);
  await gone();
  // Only the native host is asked by many, so its batch goes before both are asked again.
  await byMany("two sets, by many at once", magic);
  await gone();
  await confirm("another plan", { ...magic, planFingerprint: "0".repeat(64) }, { status: 409 });
  await confirm("other limits than were looked at", { ...magic, budget: { maxScopesPerTurn: 3 } }, { status: 409 });
  await confirm("nothing", { ...(await looked("nothing", chosen())) }, { status: 409 });
  const missing = await looked("sets of which one is mapped to nobody", chosen("magic_set", "alone"), blocked);
  await confirm("sets of which one is mapped to nobody", missing, { status: 409 });

  // A batch that completed answers for the same plan, as long as nothing would come of asking again.
  await gone();
  const free = await looked("a set that only Scryfall is asked for", chosen("free"), ready);
  const first = await confirm("a batch", free);
  if (!first) return;
  await add(jobs, [
    job("k_done", 1, { ...done, result: whole }),
    job("k_open", 2, {}),
    sync("k_sync", 3, links("k_done", "k_done")),
    sync("k_sync_open", 4, links("k_done", "k_open")),
  ]);
  const ended = async (run: string | null) => {
    await both(
      `UPDATE ${batches} SET status = 'completed', completed_at = '${later}', updated_at = '${later}'
        WHERE batch_id = (SELECT min(batch_id) FROM ${batches})`,
    );
    await both(
      `UPDATE ${units} SET state = 'completed', completed_at = '${later}', updated_at = '${later}',
        sync_run_id = ${run === null ? "NULL" : `'${named(run)}'`}
        WHERE batch_id = (SELECT min(batch_id) FROM ${batches})`,
    );
  };
  await ended("k_sync");
  const answered = await confirm("a plan that a batch has carried out", free, { stores: false });
  compare.note("a plan that a batch has carried out", answered?.fastNoOp ? null : "is not answered by it");
  await add("catalog_merge_candidates", [
    candidate("k_torn", 1, { scope_record_id: id("free"), status: "has-conflicts" }),
  ]);
  await confirm("one of whose sets has conflicts", free);
  await both("DELETE FROM catalog_merge_candidates WHERE scope_record_id LIKE 'csr\\_batch\\_%'");
  await only();
  await ended("k_sync_open");
  await confirm("one whose import goes on", free);
  await only();
  await ended(null);
  await confirm("one whose sync is gone", free);
  await only();
  await ended("k_sync");
  await both(
    `UPDATE ${batches} SET event_context = jsonb_set(event_context, '{audit,performedByUserId}', '"usr_else"')`,
  );
  await confirm("one of somebody else", free);
  // A set that TCGplayer's sets are looked up for is asked for each time.
  await gone();
  await confirm("sets that are looked up first", magic);
  await ended("k_sync");
  await confirm("sets that are looked up first, once more", magic);

  // Sets are imported again once for each preview, whoever asks how often.
  await gone();
  const again = await looked("two sets again", { ...both_, importAgain: true }, ready);
  const at1 = { ...again, previewedAt: "2027-03-02T03:04:05.678Z" };
  await confirm("two sets again", at1);
  await confirm("two sets again, repeated", at1, { stores: false });
  await confirm(
    "the same time in another way",
    { ...at1, previewedAt: "2027-03-02T05:04:05.6789+02:00" },
    { stores: false },
  );
  await confirm("another preview while it is under way", { ...at1, previewedAt: later }, { stores: false });
  await ended("k_sync");
  await confirm("a preview from before it ended", { ...at1, previewedAt: "2027-03-02T04:04:05Z" }, { stores: false });
  await confirm("a preview from after it ended", { ...at1, previewedAt: "2091-01-02T03:04:05Z" });
  await both(
    `UPDATE ${mapped} SET updated_at = '2026-04-02T03:04:05.123456Z' WHERE scope_record_id = '${id("Upper")}'`,
  );
  await confirm("one that was started, of a plan that has changed", at1, { stores: false });
  await confirm(
    "one that was not started, of a plan that has changed",
    { ...at1, planFingerprint: "p" },
    { status: 409 },
  );
  await gone();
  const now = { ...(await looked("again, as it is now", { ...both_, importAgain: true }, ready)), previewedAt: later };
  await byMany("again, by many at once", now);
  await gone();

  // What a request may not be. The TypeScript fails, and this says why.
  for (const [name, body, is] of [
    ["no fingerprint", chosen("Upper"), "planFingerprint is required."],
    ["a blank fingerprint", { ...chosen("Upper"), planFingerprint: " " }, "planFingerprint is required."],
    ["again without a time", { ...now, previewedAt: undefined }, "previewedAt is required to import again."],
    ["again with a blank time", { ...now, previewedAt: " " }, "previewedAt is required to import again."],
    ["no selection", { planFingerprint: "p" }, "validation_failed"],
  ] as const)
    for (const side of sides) {
      const answer = await compare.alone(name, side, askingTo(body), "front", side === "native" ? 400 : 500);
      if (side === "native" && !answer.text.includes(is)) compare.note(name, `is told ${answer.text}`);
    }
  await toldOf("a time that only the TypeScript reads", { ...now, previewedAt: "Jan 2 2027" }, 202, true);
  await toldOf("a time that nobody reads", { ...now, previewedAt: "soon" }, 500, true);
  await gone();

  // It is stored whole or not at all.
  await it.without(units, async () => {
    const body = await looked("sets that cannot be stored", both_, ready);
    await toldOf("sets that cannot be stored", body, 500);
  });
  await confirm("after that", await looked("after that", both_, ready));
});

const isCounted = ({ provider_key, unit }: Stored) => provider_key === "scrydex" && game(unit) === "one-piece";

/** What is counted of the set "paid", as somebody who paid for it stored it. */
export async function counts(
  { databases }: Bench,
  { add }: Pick<ReturnType<typeof confirms>, "add">,
  own: readonly Stored[],
) {
  const environment = staging.DEPLOYMENT_ENVIRONMENT;
  const slot = fingerprint({ provider: "scrydex", environment, revision: "runtime" });
  const when = (ago: number) => new Date(Date.now() - ago).toISOString();
  const { rows } = await databases.on("typescript", "catalog").query<{ unit: string; key: string; version: string }>(
    `SELECT ingestion_unit_key AS unit, profile_key AS key, profile_version AS version
       FROM ${versions} WHERE active AND lifecycle = 'active' AND provider_key = 'scrydex'`,
  );
  /** What was counted a minute ago of each kind. Without a number nobody knows what became of the request. */
  const count = async (totalCount: number | null) => {
    const at = when(60_000);
    for (const { unit } of own.filter(isCounted)) {
      const kind = unit.includes(":sealed-product:") ? "sealed" : unit.includes(":single-card:") ? "cards" : null;
      const profile = rows.find((row) => row.unit === unit);
      if (!kind || !profile) continue;
      const query = {
        ...{ environment, accountRevision: "runtime", productDomain: "one-piece", unitKey: unit, kind },
        ...{ profileKey: profile.key, profileVersion: profile.version, languageCode: "en", parentValue: "OP01" },
        ...{ providerKey: "scrydex", requestFingerprint: counting(kind, "OP01") },
      } as const;
      const [debit, query_key] = [randomUUID(), fingerprint(query)];
      const evidence = {
        ...{ query, validationKind: "page-1-count", sourceId: debit, totalCount, pageSize: 250, returnedPage: 1 },
        ...{ returnedItemCount: Math.min(totalCount ?? 0, 250), observedAt: at, expiresAt: when(60_000 - 900_000) },
      };
      const kept = { account_slot: slot, query_key, quote_id: "q", count_kind: kind, recorded_at: at };
      await add(history, [
        { ...kept, event_id: debit, event_kind: "debit", payload: { query, credits: 1 } },
        ...(totalCount === null
          ? []
          : [
              {
                ...kept,
                event_id: randomUUID(),
                event_kind: "result",
                debit_id: debit,
                payload: { outcome: "complete", evidence },
              },
            ]),
      ]);
    }
  };
  return { slot, when, count };
}

/** What the credits of Scrydex have to do with it: what was counted, and what somebody else holds. */
export const paidConfirms = withScrydex(async (bench, scrydex) => {
  const it = confirms(bench, scrydex);
  const { add, both, confirm, looked, gone } = it;
  const { compare } = bench;
  scrydex.answer(well);
  const own = await prepare(it);
  await gone();
  await both(`DELETE FROM ${history} WHERE event_kind <> 'usage'`);
  const paid = chosen("paid");
  await looked("a set that nobody counted", paid);
  await looked(
    "a set that nobody counted, with a limit",
    {
      ...paid,
      budget: { creditedProviderRequestLimits: { scrydex: 9 } },
    },
    blocked,
  );

  // Each of its kinds was counted.
  const { slot, when, count } = await counts(bench, it, own);
  await count(300);
  const limited = { ...paid, budget: { creditedProviderRequestLimits: { scrydex: 9 } } };
  const counted = await looked("a set that was counted", limited, ready);
  await confirm("a set that was counted", counted);
  await count(700);
  await confirm("a set that was counted again since, while it is imported", counted, { stores: false });
  const anew = await looked("it, as it is counted now", limited, ready);
  // The set is another batch's until that has ended, and the import that it started too.
  const ends = (status: string) => both(`UPDATE ${batches} SET status = '${status}', completed_at = now()`);
  await confirm("it, as it is counted now", anew, { status: 409 });
  await both(`UPDATE ${batches} SET event_context = jsonb_set(event_context, '{audit,forAccountId}', '"acc_else"')`);
  await confirm("it, while another operator's batch has it", anew, { status: 409 });
  await ends("completed");
  await confirm("a set that was counted again since", counted, { status: 409 });
  await confirm("it, as it is counted now, once that has ended", anew);
  await confirm("it, once more", anew, { stores: false });

  // A quote that was admitted whole holds its credits until it has used them, has ended or is over.
  const quote = randomUUID();
  const held = { account_slot: slot, quote_id: quote, recorded_at: when(1_000) };
  const allocation = (expiresAt: string, more: Row = {}) => ({
    ...held,
    event_id: randomUUID(),
    event_kind: "allocated",
    payload: {
      ...{ schemaVersion: "catalog-count-quote-allocation/v1", admission: "whole-quote", plannedCredits: 1 },
      ...{ quoteFingerprint: "a".repeat(64), authorityFingerprint: "f", expiresAt, ...more },
    },
  });
  const [magic, mostly] = [await looked("a set of another provider", chosen("Upper"), ready), "while a quote"];
  const free = async () => {
    await both(`DELETE FROM ${history} WHERE quote_id = '${quote}'`);
    await gone();
  };
  await gone();
  await add(history, [allocation(when(-600_000))]);
  await confirm(`${mostly} holds a credit`, anew, { status: 409 });
  await confirm(`${mostly} holds a credit, of another provider`, magic, { status: 409 });
  await add(history, [{ ...held, event_id: randomUUID(), event_kind: "debit", payload: {} }]);
  await confirm(`${mostly} has used its credit`, magic);
  await free();
  await add(history, [
    allocation(when(-600_000)),
    { ...held, event_id: randomUUID(), event_kind: "allocation-ended", payload: {} },
  ]);
  await confirm(`${mostly} has ended`, magic);
  await free();
  await add(history, [allocation(when(1_000))]);
  await confirm(`${mostly} is over`, magic);
  await free();
  await add(history, [allocation(when(-600_000), { plannedCredits: "1" })]);
  await confirm(`${mostly} cannot be read`, magic, { status: 409 });
  await free();
  compare.note("the sets of Scrydex", own.some(isCounted) ? null : "are not there");
  await gone();
});
